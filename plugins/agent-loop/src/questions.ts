import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { ContentHash } from '@notrecode/kernel/hash'
import { OperationDenied } from '@notrecode/kernel/errors'
import { processState } from '@notrecode/kernel/process-state'
import { DecisionAdvice, DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { runsGet, RunStates } from '@notrecode/runs/contracts'
import { type Migration, migrate, transaction } from '@notrecode/storage'
import { type MessagePart, messagesList, messagesSend, threadsArchiveHolds, threadsGet, threadsTree } from '@notrecode/threads/contracts'
import { Cause, Clock, Deferred, Duration, Effect, Option, PubSub, Result, Schedule, Schema, Scope, Stream, Struct } from 'effect'
import { agentRun } from './contracts.ts'
import { LastTurn, nextTurnOf } from './last-turn.ts'
import { QuestionNotices } from './notification.ts'
import {
  askToolView,
  askUserQuestionTimelineCard,
  askUserQuestionView,
  questionsCard,
  answersRecordItem,
  questionBand,
  questionDockItem,
  questionStatusItem,
  questionsPanel,
  questionTimelineCard,
} from './ui-metadata.ts'
import { answerTitles } from './answer-titles.ts'
import { SqlClient } from 'effect/sql'
import {
  type AskAnswer,
  type AskOutcome,
  Question,
  QuestionIdInvalid,
  QuestionNotFound,
  QuestionRefused,
  questionsAnswer,
  questionsAnswerMany,
  questionsAnswerSubagent,
  questionsAsk,
  questionsBatch,
  questionsEscalate,
  questionsPending,
  questionsWatch,
  questionsBoard,
  questionsGet,
  questionsLink,
  questionsList,
  questionsProposeAnswer,
  QuestionStored,
  AskedOnRunCard,
  AskedForCall,
  questionsUnlink,
  questionsWithdraw,
  QuestionsOptions,
  QuestionStorageFailure,
  linkValueProblem,
  recommendedLabels,
  type WorkLink,
} from './question-contracts.ts'
import { QuestionAnswers } from './question-answers.ts'
import { questionBoardOf, questionRowOf } from './question-board.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-questions',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE inbox_questions (
          id TEXT PRIMARY KEY,
          call_key TEXT NOT NULL,
          recipient TEXT NOT NULL,
          thread_id TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          question TEXT NOT NULL
        )`,
        sql`CREATE INDEX inbox_questions_key ON inbox_questions (call_key, created_at DESC)`,
      ).pipe(Effect.asVoid),
    ),
  },
  {
    id: '002-questions-relay',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // The top thread of the asking thread's delegation chain, where the question is relayed; null for earlier rows.
          sql`ALTER TABLE inbox_questions ADD COLUMN relay_thread_id TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '003-questions-anchor',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // Where each question was asked: the tool-call message of a thread. Written once at ask time, so a card or a
          // read by call never scans a thread's messages again (the 200-message scan byCall falls back to old rows only).
          sql`CREATE TABLE inbox_question_anchors (
            question_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            call_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (question_id, thread_id, call_id)
          )`,
          sql`CREATE INDEX inbox_question_anchors_call ON inbox_question_anchors (thread_id, call_id)`,
          // The person's own reply an answer was confirmed from; one reply answers one question (the unique index).
          sql`ALTER TABLE inbox_questions ADD COLUMN answered_from_message_id TEXT`,
          sql`CREATE UNIQUE INDEX inbox_questions_from_message ON inbox_questions (answered_from_message_id)
            WHERE answered_from_message_id IS NOT NULL`,
        ]),
      ),
    ),
  },
  {
    id: '004-questions-batch',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // A batched ask stores one row per question, grouped under the first question's id (`batch_id`) and ordered
          // by `batch_index`: the timeline card reads the whole form by call id through this group.
          sql`ALTER TABLE inbox_questions ADD COLUMN batch_id TEXT`,
          sql`ALTER TABLE inbox_questions ADD COLUMN batch_index INTEGER NOT NULL DEFAULT 0`,
          sql`UPDATE inbox_questions SET batch_id = id WHERE batch_id IS NULL`,
          sql`CREATE INDEX inbox_questions_batch ON inbox_questions (batch_id, batch_index)`,
        ]),
      ),
    ),
  },
  {
    id: '005-questions-earlier-pass',
    // One row once the one-time pass over the questions asked before they climbed and timed out has run: its outcomes.
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE inbox_questions_earlier_pass (ran_at INTEGER NOT NULL, summary TEXT NOT NULL)`),
    ),
  },
  {
    // Only the answers their asking thread was not told yet, almost always none: each start looks for them, and without
    // this it reads every question ever asked.
    // migration-guard-allow: reading the 82 questions of a busy installation takes 0.5 ms, 29 ms from a cold disk (2026-12-25), once
    id: '006-questions-answers-due',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX inbox_questions_answer_due ON inbox_questions (status, created_at)
        WHERE json_extract(question, '$.answerDue') IS NOT NULL`),
    ),
  },
  {
    id: '007-questions-tell',
    // `tell_at`: when an answer no agent has heard yet is looked at again; null once a call or a message brought it.
    // `tell_send`: the send it was given in, whose answers are told together. They replace the `answerDue` mark.
    // migration-guard-allow: one row per question; on 20,000 made-up ones the columns, the few marks carried over and the index take 2 ms in memory (2026-12-25), once
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`ALTER TABLE inbox_questions ADD COLUMN tell_at INTEGER`,
          sql`ALTER TABLE inbox_questions ADD COLUMN tell_send TEXT`,
          sql`UPDATE inbox_questions SET tell_at = created_at, tell_send = json_extract(question, '$.answerDue'), question = json_remove(question, '$.answerDue')
                WHERE status IN ('answered', 'skipped') AND json_extract(question, '$.answerDue') IS NOT NULL`,
          sql`DROP INDEX inbox_questions_answer_due`,
          sql`CREATE INDEX inbox_questions_tell ON inbox_questions (tell_at) WHERE tell_at IS NOT NULL`,
        ]),
      ),
    ),
  },
]

/** How long an answer waits to be heard before the sweep tells it again, and for how long it keeps trying. */
const tellAgainMillis = 60_000
const tellForMillis = 24 * 3_600_000
/** One press, or one round of the sweep: the answers it stored are told together. */
interface Send {
  readonly id: string
  readonly tellAt: number
}
/** The turn that asked a question, and since when it is over. */
interface AskingTurn {
  readonly state: 'none' | 'live' | 'stopped' | 'ended'
  readonly overAt?: number
}
interface Asked {
  readonly question: Question
  readonly turn: AskingTurn
}
const newSend = Effect.map(Clock.currentTimeMillis, (now): Send => ({ id: WallClock.randomId(), tellAt: now + tellAgainMillis }))
/** No call returns the answer: the question was asked with `wait: false`, or had timed out before it was answered. */
const outlivedItsCall = (question: Question) => question.detached === true || QuestionAnswers.isLate(question)
/** This server is closing, or gave its work to the next one, and starts no turn any more: the next one does. */
const leftToNextServer = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause) || Option.exists(Cause.findErrorOption(cause), error => error instanceof OperationDenied && error.by === drainGateContribution)

const QuestionJson = Schema.fromJsonString(Question)
/** The column rows these queries read, decoded once: a schema built in a function body compiles on every call. */
const QuestionIdRows = Schema.Array(Schema.Struct({ id: Schema.String }))
const TellSendRows = Schema.Array(Schema.Struct({ tell_send: Schema.String }))
const AnchorRows = Schema.Array(Schema.Struct({ question_id: Schema.String }))
const AnchorPlaceRows = Schema.Array(Schema.Struct({ question_id: Schema.String, message_id: Schema.String, call_id: Schema.String }))
const AnchorTotalRows = Schema.Array(Schema.Struct({ total: Schema.Number }))
const decodeQuestion = Schema.decodeUnknownEffect(QuestionJson)
const encodeQuestion = Schema.encodeEffect(QuestionJson)
const AskedQuestionText = Schema.Struct({ question: Schema.String })
/** The input a `questions.ask` tool call was posted with: the batch shape, or the one-question shape older rows hold. */
const AskedInput = Schema.Union([
  Schema.Struct({
    questions: Schema.Array(AskedQuestionText),
    questionIds: Schema.optionalKey(Schema.Array(Schema.String)),
    questionId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ question: Schema.String, questionId: Schema.optionalKey(Schema.String) }),
])
type AskedInput = typeof AskedInput.Type
const decodeAskedInput = Schema.decodeUnknownOption(AskedInput)
const askedTexts = (input: AskedInput): ReadonlyArray<{ readonly question: string }> =>
  'questions' in input ? input.questions : [{ question: input.question }]
const askedBatchId = (input: AskedInput): string | undefined => ('questions' in input ? (input.questionIds?.[0] ?? input.questionId) : input.questionId)
/** `threads.access` answers the caller's rights on a thread; answering a question needs the `read` one. */
const ThreadRead = Schema.decodeUnknownOption(Schema.Struct({ rights: Schema.Array(Schema.String) }))
/** A kernel call by id answers its errors as `unknown`: the tag is parsed once, never cast to a domain type. */
const WireFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))
/** The agent loop stamps each step's messages with its run (`agent.step`); the call's run is the asking call's correlation. */
const decodeStepStamp = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

const fnv1a = (text: string) => ContentHash.of(text).toString(16)

/**
 * The same tool call asked again (a turn resumed after a restart re-runs its unfinished call) finds its question by this
 * key instead of asking twice: the call's run, its thread and the question text.
 */
const callKey = (input: { readonly runId: string; readonly threadId: string | null; readonly questions: ReadonlyArray<{ readonly question: string }> }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(JSON.stringify(input.questions.map(question => question.question.trim())))}`
/** The key of the questions a CLI asked for its own tool call (`AskedForCall`): that call's row reads them by its id. */
const cliCallKey = (threadId: string, callId: string) => `call:${threadId}:${callId}`
/** The key older single-question rows were stored under, so a resumed call still finds its question after the change. */
const legacyCallKey = (input: { readonly runId: string; readonly threadId: string | null; readonly question: string }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(input.question.trim())}`

const humanBehind = (participant: Participant): string =>
  participant.kind === 'human' ? participant.id : participant.onBehalfOf === undefined ? 'local' : humanBehind(participant.onBehalfOf)

/** Wakes a waiting `questions.ask` in this process at once; another process's answer is found by the poll. */
const waiters = processState({
  key: '@notrecode/agent-loop/questions#waiters',
  make: () => new WeakMap<SqlClient.SqlClient, Map<string, Deferred.Deferred<void>>>(),
})

const exposures = exposeTools({
  name: 'questions',
  entries: [
    {
      _tag: 'Tool',
      operation: questionsAsk.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          '{status}[[: {selected|join:, }]][[ “{custom}”]]',
          { each: 'answers', lines: ['  {question|firstLine|head:80}: {status}[[ → {selected|join:, }]][[ “{custom}”]]'] },
          '{note}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsAnswer.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}[[ → {answer.selected|join:, }]][[ “{answer.custom}”]]'] },
    },
    {
      _tag: 'Tool',
      operation: questionsAnswerMany.id,
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'results',
            lines: [
              '[[{question.status}: {question.question|firstLine|head:80}]][[ → {question.answer.selected|join:, }]][[ “{question.answer.custom}”]][[{id}: {refused.message}]]',
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsProposeAnswer.id,
      cli: { positional: ['id'], flags: { messageId: 'message' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', 'a reply is proposed: answer it to confirm'] },
    },
    {
      _tag: 'Tool',
      operation: questionsWithdraw.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsLink.id,
      cli: { positional: ['id'], flags: { kind: 'kind', value: 'value', label: 'label' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', { each: 'links', lines: ['  linked {kind}: {value}'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsUnlink.id,
      cli: { positional: ['id'], flags: { kind: 'kind', value: 'value' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', { each: 'links', lines: ['  linked {kind}: {value}'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsList.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{id|head:8}\t{status}\t{question|firstLine|head:80}', { each: 'options', lines: ['    - {label}[[: {description}]]'] }],
            empty: 'no open questions.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsBoard.id,
      cli: { flags: { threadId: 'thread', status: 'status', direction: 'direction', limit: 'limit' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'rows',
            lines: ['{directionText|lower}	{status}	{text|firstLine|head:80}[[ · {detail}]][[ · {link.kind} {link.value}]]'],
            empty: 'nothing asked in this thread, and nothing waiting for you.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsGet.id,
      cli: { positional: ['id'], flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: ['{status} · asked by {askedBy}', '{question}', { each: 'options', lines: ['  - {label}[[: {description}]]'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsAnswerSubagent.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}[[ → {answer.selected|join:, }]][[ “{answer.custom}”]]'] },
    },
    {
      _tag: 'Tool',
      operation: questionsEscalate.id,
      cli: { positional: ['id'], flags: { reason: 'reason' } },
      render: { _tag: 'Text', lines: [{ each: '', lines: ['passed up: {question|firstLine|head:80}'], empty: 'nothing was passed up.' }] },
    },
    {
      _tag: 'Tool',
      operation: questionsPending.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [{ each: '', lines: ['{id|head:8}\t{question|firstLine|head:80}'], empty: 'nothing waits on you in this thread.' }],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsBatch.id,
      cli: { flags: { threadId: 'thread', callId: 'call' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{status}\t{question|firstLine|head:80}', { each: 'options', lines: ['    - {label}[[: {description}]]'] }],
            empty: 'this call asked no question.',
          },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: questionsWatch.id,
      reason: 'subscription: an open question form follows it to read its thread again; questions.pending is the exposed read',
    },
  ],
})

/**
 * Questions with choices that wait for the user's answer, stored in SQLite and shown as an inbox row (when the inbox is
 * loaded), a timeline card under the `questions.ask` tool row (`src/ui/question-card.ts`, when the web shell is loaded),
 * `notre questions …` and MCP tools. Part of the agent loop (`questions` in its config). Needs the `SqlClient`.
 */
/** The person reads the recommended choice first (owner, 2026-12-17: "the recommended option comes first"); the rest keep their order. */
const recommendedFirst = (options: ReadonlyArray<Question['options'][number]>) => [
  ...options.filter(option => option.recommended === true),
  ...options.filter(option => option.recommended !== true),
]

export const questionContributions = Effect.fn('question contributions')(function* (options: QuestionsOptions = {}) {
  const settings = yield* Schema.decodeUnknownEffect(QuestionsOptions)(options)
  const sql = yield* SqlClient.SqlClient
  const scope = yield* Scope.Scope
  yield* migrate({ plugin: 'agent-loop-questions', migrations })
  const defaultTimeout = settings.defaultTimeoutSeconds ?? 1_800
  const parentWindow = settings.parentWindowSeconds ?? 300
  /** Agents hold a question for half its timeout at most, so the person still sees it before a timeout answers it. */
  const climbEnds = (question: { readonly createdAt: number; readonly expiresAt: number }) =>
    question.createdAt + Math.floor((question.expiresAt - question.createdAt) / 2)
  const changes = yield* PubSub.unbounded<{ readonly questionId: string; readonly threads: ReadonlyArray<string>; readonly recipient: string }>()
  /** Which threads show a question now: the asking one, where it is relayed, who holds it. */
  const changeOf = (question: Question) => ({
    questionId: question.id,
    threads: [question.threadId, question.relayThreadId, question.heldBy?.threadId].flatMap(thread => (thread == null ? [] : [thread])),
    recipient: question.recipient,
  })
  /** Tells `questions.watch` that these questions were written. */
  const announce = (questions: ReadonlyArray<Question>) => Effect.forEach(questions, question => PubSub.publish(changes, changeOf(question)), { discard: true })
  const poll = Duration.millis(settings.pollMillis ?? 1_000)
  const pending = waiters.get(sql) ?? new Map<string, Deferred.Deferred<void>>()
  waiters.set(sql, pending)

  const storageFailure = (cause: { readonly message: string }) =>
    new QuestionStorageFailure({
      message: `questions could not be read or written: ${cause.message}`,
      hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
    })
  const rows = (query: Effect.Effect<ReadonlyArray<{ readonly question: string }>, { readonly message: string }>) =>
    query.pipe(
      Effect.flatMap(found => Effect.forEach(found, row => decodeQuestion(row.question))),
      Effect.mapError(storageFailure),
    )
  const byId = (id: string) =>
    Effect.map(rows(sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE id = ${id}`), found => Option.fromUndefinedOr(found[0]))
  /** The question ids starting with `prefix`, newest first: what a copied question id is resolved against. */
  const matching = (prefix: string) =>
    sql<{ readonly id: string }>`SELECT id FROM inbox_questions WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`}
        ORDER BY created_at DESC, rowid DESC LIMIT 10`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(QuestionIdRows)(found)),
      Effect.map(found => found.map(row => row.id)),
      Effect.mapError(storageFailure),
    )
  /** Every row of one ask call (one row for a single question), in the order the call asked them. */
  const byKey = (key: string) =>
    Effect.map(
      rows(sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE call_key = ${key} ORDER BY created_at ASC, rowid ASC`),
      found => found.toSorted((left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0)),
    )
  const batchIdOf = (question: Question) => question.batch?.id ?? question.id
  /** The rows of one call key, falling back to the legacy single-question key for rows stored before the batch shape. */
  const questionsForKey = (input: {
    readonly runId: string
    readonly threadId: string | null
    readonly questions: ReadonlyArray<{ readonly question: string }>
  }) =>
    Effect.gen(function* () {
      const found = yield* byKey(callKey(input))
      if (found.length > 0 || input.questions.length !== 1) return found
      const first = input.questions[0]

      return first === undefined ? found : yield* byKey(legacyCallKey({ runId: input.runId, threadId: input.threadId, question: first.question }))
    })
  /** The rows of one batch in ask order, as they are now; a single question is its own batch of one. */
  const siblingsOf = (question: Question) =>
    rows(
      sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE batch_id = ${batchIdOf(question)}
          ORDER BY batch_index ASC, rowid ASC`,
    ).pipe(Effect.map(found => (found.length === 0 ? [question] : found)))
  const insert = (question: Question, key: string) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql`INSERT INTO inbox_questions (id, call_key, recipient, thread_id, relay_thread_id, status, created_at, question, batch_id, batch_index)
              VALUES (${question.id}, ${key}, ${question.recipient}, ${question.threadId}, ${question.relayThreadId ?? null}, ${question.status}, ${question.createdAt}, ${json}, ${batchIdOf(question)}, ${question.batch?.index ?? 0})`,
    ).pipe(Effect.asVoid, Effect.mapError(storageFailure))
  /** The agent has these answers: the call that asked returned them, or a message brought them. */
  const told = (ids: ReadonlyArray<string>) =>
    sql`UPDATE inbox_questions SET tell_at = NULL WHERE ${sql.in('id', ids)} AND tell_at IS NOT NULL`.pipe(Effect.asVoid, Effect.mapError(storageFailure))
  /**
   * Moves a question on from `from` (open, or expired for a late answer); false when another answer (or the expiry) got
   * there first. Whoever settles it closes its inbox row and its row in the thread, so a Skip, a withdrawal or an answer
   * whose asking call already stopped leaves nothing open behind. With `send`, the agent is owed the answer until `told`.
   */
  const settle = (question: Question, from: 'open' | 'expired' | 'held' = 'open', fromMessageId?: string, send?: Send) =>
    Effect.flatMap(
      encodeQuestion(question),
      // `held`: still open and still with the parent agent, so a parent's answer never overtakes a pass-up to the person.
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET status = ${question.status}, question = ${json},
              answered_from_message_id = ${fromMessageId ?? null}, tell_at = ${send?.tellAt ?? null}, tell_send = ${send?.id ?? null}
            WHERE id = ${question.id} AND status = ${from === 'held' ? 'open' : from}
              AND (${from === 'held' ? 1 : 0} = 0 OR json_extract(question, '$.heldBy') IS NOT NULL) RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
      // The thread's one notice follows what still waits: a batch of three stays listed until its last question is answered.
      Effect.tap(settled =>
        settled
          ? Effect.all([announce([question]), refreshNotice(question).pipe(Effect.catchCause(() => Effect.void)), closeAskRow(question)], { discard: true })
          : Effect.void,
      ),
    )
  /** Rewrites the record in place whatever its status (an appended link): false when the row is gone. */
  const save = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json => sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json} WHERE id = ${question.id} RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
    )
  /** Hands a question the parent agent held to the person: false when it settled or was passed up meanwhile. */
  const release = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json}
            WHERE id = ${question.id} AND status = 'open' AND json_extract(question, '$.heldBy') IS NOT NULL RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
      Effect.tap(released => (released ? announce([question]) : Effect.void)),
    )
  /** Rewrites an open question in place without changing its status (a proposal): false when it settled meanwhile. */
  const saveOpen = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json}
            WHERE id = ${question.id} AND status = 'open' RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
      Effect.tap(saved => (saved ? announce([question]) : Effect.void)),
    )
  /** Every question anchored to one `threadId` + `callId`, in the order they were anchored at ask time. */
  const anchorsOfCall = (threadId: string, callId: string) =>
    sql<{ readonly question_id: string }>`SELECT question_id FROM inbox_question_anchors
          WHERE thread_id = ${threadId} AND call_id = ${callId} ORDER BY created_at ASC, rowid ASC`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorRows)(found)),
      Effect.map(found => found.map(row => row.question_id)),
      Effect.mapError(storageFailure),
    )
  /** The first question a `threadId` + `callId` pair names, from the anchor stored at ask time: no message is read. */
  const anchorOfCall = (threadId: string, callId: string) => Effect.map(anchorsOfCall(threadId, callId), found => Option.fromUndefinedOr(found[0]))
  /** Where each question of one thread was asked: one query for the list, never a message scan per row. */
  const anchorsOfThread = (threadId: string) =>
    sql<{ readonly question_id: string; readonly message_id: string; readonly call_id: string }>`SELECT question_id, message_id, call_id
          FROM inbox_question_anchors WHERE thread_id = ${threadId}`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorPlaceRows)(found)),
      Effect.map(found => new Map(found.map(row => [row.question_id, { messageId: row.message_id, callId: row.call_id }]))),
      Effect.mapError(storageFailure),
    )
  const anchorCount = (questionId: string) =>
    sql<{ readonly total: number }>`SELECT COUNT(*) AS total FROM inbox_question_anchors WHERE question_id = ${questionId}`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorTotalRows)(found)),
      Effect.map(found => found[0]?.total ?? 0),
      Effect.mapError(storageFailure),
    )
  const saveAnchor = (questionId: string, threadId: string, callId: string, messageId: string) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      at =>
        sql`INSERT OR IGNORE INTO inbox_question_anchors (question_id, thread_id, call_id, message_id, created_at)
            VALUES (${questionId}, ${threadId}, ${callId}, ${messageId}, ${at})`,
    ).pipe(Effect.asVoid, Effect.mapError(storageFailure))

  const notFound = (what: string) => new QuestionNotFound({ message: `no question ${what}`, hint: 'List open questions with `notre questions list`.' })

  /** The question a copied id names: the full id, or any unique prefix of at least `minIdPrefix` characters. */
  const resolveId = (raw: string) =>
    Effect.gen(function* () {
      const resolution = yield* resolveIdPrefix({ raw, candidates: matching })
      if (resolution._tag === 'TooShort')
        return yield* new QuestionIdInvalid({
          id: resolution.prefix,
          reason: 'too-short',
          matches: [],
          message: `question id ${resolution.prefix} is too short to name one question`,
          hint: `Pass at least the first ${minIdPrefix} characters \`notre questions list\` prints, or the full id.`,
        })
      if (resolution._tag === 'Ambiguous')
        return yield* new QuestionIdInvalid({
          id: resolution.prefix,
          reason: 'ambiguous',
          matches: resolution.candidates,
          message: `question id ${resolution.prefix} matches ${resolution.candidates.length} questions`,
          hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
        })
      if (resolution._tag === 'None') return yield* notFound(resolution.prefix)

      return resolution.id
    })

  const answerOf = (question: Question): AskAnswer => ({
    questionId: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    status: question.status,
    selected: question.answer?.selected ?? [],
    custom: question.answer?.custom ?? null,
    ...(question.answer?.via === undefined ? {} : { via: question.answer.via }),
  })

  const outcomeOf = (questions: ReadonlyArray<Question>): AskOutcome => {
    const first = questions[0]
    if (first === undefined) return { questionId: '', status: 'withdrawn', selected: [], custom: null, answers: [], note: 'The question was withdrawn.' }
    const answers = questions.map(answerOf)
    const head = answers[0]!
    if (questions.length === 1) {
      const selected = head.selected
      const custom = head.custom
      const chosen = `${selected.length === 0 ? '' : `: ${selected.join(', ')}`}${custom === null ? '' : ` (“${custom}”)`}`
      const answeredNotes = {
        person: `The user answered${chosen}.`,
        parent: `Your parent agent answered${chosen}.`,
        recommended: `No answer before the timeout, so your recommended choice was applied${chosen}.`,
      }
      const notes = {
        answered: answeredNotes[head.via ?? 'person'],
        skipped: 'The user skipped the question: continue without it and do not ask it again.',
        withdrawn: 'The question was withdrawn: its answer is no longer needed, so continue without it.',
        expired: 'No answer before the question expired: continue with what the answer does not block, and say what still needs the user’s decision.',
        open: 'Still waiting for the answer.',
      } satisfies Record<Question['status'], string>
      return { questionId: head.questionId, status: head.status, selected, custom, answers, note: notes[first.status] }
    }
    // A withdrawn question says nothing about how the rest of its form ended.
    const kept = questions.filter(question => question.status !== 'withdrawn')
    const batchStatus = (): Question['status'] => {
      if (kept.length === 0) return 'withdrawn'
      if (kept.every(question => question.status === 'skipped')) return 'skipped'
      if (kept.every(question => question.status === 'expired')) return 'expired'
      if (kept.some(question => question.status === 'answered')) return 'answered'
      if (kept.some(question => question.status === 'open')) return 'open'
      return kept[0]?.status ?? first.status
    }
    const status = batchStatus()
    const said = (answer: AskAnswer) => {
      const line = answer.question.split('\n')[0] ?? ''
      if (answer.status === 'answered') {
        const chosen = [...answer.selected, ...(answer.custom === null ? [] : [`“${answer.custom}”`])].join(', ')
        const by = { parent: ' (your parent agent answered)', recommended: ' (recommended, applied on timeout)' }
        return `${line} → ${chosen}${answer.via === undefined ? '' : by[answer.via]}`
      }
      if (answer.status === 'skipped') return `${line} → skipped`
      if (answer.status === 'withdrawn') return `${line} → withdrawn`
      if (answer.status === 'expired') return `${line} → expired without an answer`
      return `${line} → still waiting`
    }
    const answered = questions.filter(question => question.status === 'answered').length
    const settledNotes = {
      skipped: 'The user skipped the questions: continue without them and do not ask again.',
      expired: 'No answer before the questions expired: continue with what the answer does not block, and say what still needs the user’s decision.',
      withdrawn: 'The questions were withdrawn: their answers are no longer needed, so continue without them.',
    } satisfies Partial<Record<Question['status'], string>>
    const note =
      status === 'skipped' || status === 'expired' || status === 'withdrawn'
        ? settledNotes[status]
        : `The user answered ${answered} of ${questions.length} questions: ${answers.map(said).join('; ')}. Continue with what was answered and do not ask the skipped ones again.`
    return { questionId: head.questionId, status, selected: head.selected, custom: head.custom, answers, note }
  }

  const wait = (questions: ReadonlyArray<Question>): Effect.Effect<AskOutcome, QuestionStorageFailure, Kernel> =>
    Effect.gen(function* () {
      const ids = questions.map(question => question.id)
      let current = questions
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each wake re-reads the rows the previous one changed
      while (true) {
        const open = current.filter(question => question.status === 'open')
        if (open.length === 0) break
        const now = yield* Clock.currentTimeMillis
        let nextExpiry = Number.POSITIVE_INFINITY
        const unanswered: Array<Question> = []
        yield* Effect.forEach(
          open.filter(question => now >= question.expiresAt),
          question => expire(question, now),
          { discard: true },
        )
        for (const question of open) {
          if (now >= question.expiresAt) continue
          nextExpiry = Math.min(nextExpiry, question.expiresAt)
          if (question.heldBy === undefined) continue
          if (now >= question.heldBy.until) unanswered.push(question)
          else nextExpiry = Math.min(nextExpiry, question.heldBy.until)
        }
        if (unanswered.length > 0) yield* passUp(unanswered, { by: 'agent-loop', reason: 'the agent holding it did not answer in time' })
        // A call that registered itself before asking (`ask`) keeps its own wake, so a sweep tick can never read it as
        // a question nobody waits on.
        // One that already fired (a part of the form was answered) is replaced: waiting on it again would not wait at all.
        const registered = ids.map(id => pending.get(id)).find(each => each !== undefined)
        const wake = registered === undefined || (yield* Deferred.isDone(registered)) ? yield* Deferred.make<void>() : registered
        for (const id of ids) pending.set(id, wake)
        current = yield* Effect.forEach(current, question => Effect.map(byId(question.id), found => Option.getOrElse(found, () => question)))
        if (!current.some(question => question.status === 'open')) break
        const waitFor = Number.isFinite(nextExpiry) ? Duration.min(poll, Duration.millis(Math.max(0, nextExpiry - now))) : poll
        yield* Effect.raceFirst(Deferred.await(wake), Effect.sleep(waitFor))
      }

      return outcomeOf(current)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of questions.map(question => question.id)) pending.delete(id)
        }),
      ),
    )

  const relayCallId = (id: string) => `question:${id}`

  /**
   * A thread's place in its delegation chain, from one `threads.tree` read: the threads above it along `delegation` parent
   * edges, nearest first and ending at the top of the chain, and its own title. No ancestors for a top-level thread and
   * when the threads plugin is not loaded.
   */
  const delegationChain = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const tree = yield* kernel.invoke(threadsTree, { threadId }).pipe(Effect.orElseSucceed(() => null))

      if (tree === null) return { ancestors: [], title: null }
      const nodes = new Map(tree.nodes.map(node => [node.thread.id, node]))
      const parentOf = (id: string) => {
        const edge = nodes.get(id)?.parent
        return edge === undefined || edge === null || edge.kind !== 'delegation' ? null : edge.threadId
      }
      const ancestors: Array<string> = []
      for (let next = parentOf(threadId); next !== null && next !== threadId && ancestors.length < 64 && !ancestors.includes(next); next = parentOf(next))
        ancestors.push(next)
      const title = nodes.get(threadId)?.thread.title.trim() ?? ''
      return { ancestors, title: title === '' ? null : title }
    })

  /** Posts a relayed part in the parent thread once: a resumed turn re-runs the ask and must not duplicate the row. */
  const postRelay = (questions: ReadonlyArray<Question>, part: MessagePart, anchorKey: string) =>
    Effect.gen(function* () {
      const first = questions[0]
      const thread = first?.relayThreadId
      if (first === undefined || thread === undefined) return
      if ((yield* anchorsOfCall(thread, anchorKey)).length > 0) return
      const kernel = yield* Kernel
      const sent = yield* kernel.invoke(messagesSend, { thread, parts: [part] })
      yield* Effect.forEach(questions, question => saveAnchor(question.id, thread, anchorKey, sent.id), { discard: true })
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logWarning(`question relay to ${questions[0]?.relayThreadId ?? 'its parent'} failed; the question still waits in its own thread`, cause),
      ),
    )

  const closeRelay = (questions: ReadonlyArray<Question>, outcome: AskOutcome) =>
    Effect.gen(function* () {
      const first = questions[0]
      const thread = first?.relayThreadId
      if (first === undefined || thread === undefined) return
      const callId = relayCallId(batchIdOf(first))
      // A question the parent agent settled while it held it never reached the top thread: no relayed call to close.
      const stored = yield* Effect.forEach(questions, question => Effect.map(byId(question.id), found => Option.getOrElse(found, () => question)))
      const neverHeld = stored.every(question => question.heldBy === undefined && question.escalation === undefined)
      if (!neverHeld && (yield* anchorsOfCall(thread, callId)).length === 0) return
      yield* postRelay(questions, { _tag: 'ToolResult', callId, output: { ...outcome }, isError: false }, `${callId}:result`)
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${questions[0]?.id ?? '?'}: its relayed call did not close`, cause)))

  /** The thread a question's notice and form gather in: where it is relayed, else where it was asked; null outside a thread. */
  const gatheredIn = (question: Question) => question.relayThreadId ?? question.threadId

  /** Every question waiting on `recipient` in one thread's form, oldest ask first: the thread's own and those relayed to it. */
  const awaitingPerson = (thread: string, recipient: string) =>
    rows(
      sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ${recipient}
          AND (relay_thread_id = ${thread} OR (thread_id = ${thread} AND relay_thread_id IS NULL))
          ORDER BY created_at ASC, rowid ASC`,
    ).pipe(Effect.map(found => found.filter(question => question.heldBy === undefined)))

  /**
   * The last time each thread's row was written here: a reopen must come after its close and a close at or after its
   * last write, even within one millisecond, or the inbox drops it as stale.
   */
  const noticeClock = new Map<string, number>()
  const stampNotice = (key: string, after: boolean) =>
    Effect.map(Clock.currentTimeMillis, now => {
      const last = noticeClock.get(key) ?? 0
      const at = Math.max(now, after ? last + 1 : last)
      noticeClock.set(key, at)
      return at
    })

  /** One inbox row for everything a thread waits on, in ask order: a later ask joins the row instead of stacking another. */
  const publishNotice = (waiting: ReadonlyArray<Question>, row: { readonly key: string; readonly at: number } | null) =>
    Effect.gen(function* () {
      const first = waiting[0]
      if (first === undefined) return
      const kernel = yield* Kernel
      const thread = gatheredIn(first)
      const single = waiting.length === 1
      const lines = waiting.flatMap(question => [
        ...(single || question.header === undefined ? [] : [`${question.header}:`]),
        question.question,
        ...question.options.map(
          option =>
            `- ${option.label}${option.recommended === true ? ' (recommended)' : ''}${option.description === undefined ? '' : `: ${option.description}`}`,
        ),
        ...(question.relayThreadId === undefined ? [] : [`Asked by a subagent in thread ${question.threadId}.`]),
      ])
      yield* QuestionNotices.publish({
        participant: first.recipient,
        questionId: batchIdOf(first),
        ...(row === null ? {} : { key: row.key, at: row.at }),
        // Several questions are answered as one form in the timeline card: one-press inbox chips would only answer the first.
        choices: single ? first.options.map(option => option.label) : [],
        // The question is the row's title (Linear's and GitHub's inbox lead with the thing itself, not its type).
        title: first.question.split('\n')[0] ?? '',
        body: [
          ...lines,
          // Backticked: a surface that draws the row's own answers drops the terminal's line (`inbox/src/ui/notifications.ts`).
          single
            ? `Answer in the thread, or: \`notre questions answer ${first.id} --selected '["…"]'\``
            : `Answer the questions in the thread, or list them: \`notre questions list${thread === null ? '' : ` --thread ${thread}`}\``,
        ].join('\n'),
        thread,
      }).pipe(Effect.provideService(Kernel, kernel))
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${waiting[0]?.id ?? '?'}: no inbox row (the inbox plugin is not loaded)`, cause)))

  /**
   * Brings the thread's one inbox row up to date after `sample` was asked, answered or passed up: it lists what still
   * waits on the person there, in ask order, and closes once nothing does. A question asked outside a thread keeps a row
   * of its own ask.
   */
  const refreshNotice = (sample: Question) =>
    Effect.gen(function* () {
      const thread = gatheredIn(sample)
      if (thread === null) {
        const waiting = (yield* siblingsOf(sample)).filter(question => question.status === 'open' && question.heldBy === undefined)
        if (waiting.length === 0) yield* closeNotice(sample)
        else yield* publishNotice(waiting, null)
        return
      }
      const waiting = yield* awaitingPerson(thread, sample.recipient)
      // A row written before rows were kept per thread is keyed by its ask: it closes with that ask.
      if (!waiting.some(question => batchIdOf(question) === batchIdOf(sample))) yield* closeNotice(sample)
      const key = `thread:${thread}`
      const at = yield* stampNotice(key, waiting.length > 0)
      if (waiting.length > 0) return yield* publishNotice(waiting, { key, at })
      yield* QuestionNotices.resolve({ participant: sample.recipient, questionId: batchIdOf(sample), key, at, thread })
    })

  /** The question settled: its inbox row closes, wherever it was answered. */
  const closeNotice = (question: Question) =>
    Effect.asVoid(
      QuestionNotices.resolve({
        participant: question.recipient,
        questionId: batchIdOf(question),
        thread: question.relayThreadId ?? question.threadId,
      }),
    )

  /**
   * Where the asking thread's tool call for these questions is, looked up while its page is still recent and stored with
   * them: a card, a relay retry or `questions.get` then reads one indexed row instead of a thread's last 200 messages.
   * Looked up before the questions are stored: the page of a long thread is read in steps, and other work between two of
   * them would find a question that waits with no notice in the inbox. Best effort: a question whose call page already
   * rolled over keeps the old `byCall` path.
   */
  const findAsk = (threadId: string | null, asked: ReadonlyArray<{ readonly question: string }>) =>
    Effect.gen(function* () {
      if (threadId === null) return null
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: threadId, order: 'desc', limit: 50 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      for (const message of page.messages)
        for (const part of message.parts) {
          if (part._tag !== 'ToolCall' || (part.tool !== questionsAsk.id && part.tool !== 'AskUserQuestion')) continue
          const input = decodeAskedInput(part.input)
          const rawFirst = Option.match(input, { onNone: () => '', onSome: value => askedTexts(value)[0]?.question ?? '' })
          const storedFirst = asked[0]?.question ?? ''
          if (rawFirst !== storedFirst && !storedFirst.endsWith(` asks: ${rawFirst}`)) continue
          if ((yield* anchorsOfCall(threadId, part.callId)).length > 0) continue
          return { threadId, callId: part.callId, messageId: message.id }
        }

      return null
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`a question's tool call was not found in thread ${threadId ?? '?'}`, cause).pipe(Effect.as(null))))

  const relayOptions = (options: ReadonlyArray<Question['options'][number]>) =>
    options.map(option => (option.description === undefined ? { label: option.label } : { label: option.label, description: option.description }))

  const relayPart = (questions: ReadonlyArray<Question>, threadId: string | null): MessagePart => {
    const first = questions[0]!
    if (questions.length === 1 && first.batch === undefined)
      return {
        _tag: 'ToolCall',
        callId: relayCallId(first.id),
        tool: questionsAsk.id,
        input: {
          question: first.question,
          options: relayOptions(first.options),
          multiSelect: first.multiSelect,
          ...(first.allowCustom === false ? { allowCustom: false } : {}),
          ...(first.header === undefined ? {} : { header: first.header }),
          questionId: first.id,
          askedIn: threadId,
        },
      }
    return {
      _tag: 'ToolCall',
      callId: relayCallId(batchIdOf(first)),
      tool: questionsAsk.id,
      input: {
        questions: questions.map(question => ({
          question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          options: relayOptions(question.options),
          multiSelect: question.multiSelect,
          ...(question.allowCustom === false ? { allowCustom: false } : {}),
          ...(question.preview === null ? {} : { preview: question.preview }),
        })),
        questionIds: questions.map(question => question.id),
        askedIn: threadId,
      },
    }
  }

  /**
   * The tool-call row of a question a CLI harness asked through its own channel (Claude Code's AskUserQuestion, Codex's
   * request_user_input): the native loop already posted its own tool call, so the timeline card renders the same row and
   * inline form on every harness. Posted after the rows exist, so the card never reads before the question is stored.
   */
  const postAskRow = (questions: ReadonlyArray<Question>, threadId: string) =>
    Effect.gen(function* () {
      const first = questions[0]
      if (first === undefined) return
      const kernel = yield* Kernel
      const callId = relayCallId(first.id)
      const input = {
        questions: questions.map(question => ({
          question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          options: relayOptions(question.options),
          multiSelect: question.multiSelect,
          ...(question.allowCustom === false ? { allowCustom: false } : {}),
          ...(question.preview === null ? {} : { preview: question.preview }),
        })),
        questionIds: questions.map(question => question.id),
      }
      const sent = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'ToolCall', callId, tool: questionsAsk.id, input }], once: callId })
      yield* Effect.forEach(questions, question => saveAnchor(question.id, threadId, callId, sent.id), { discard: true })
      // Answered before it had a row: whoever answered found nothing to close.
      yield* closeAskRow(first)
    }).pipe(
      // A row without its anchor is one nobody can close.
      Effect.uninterruptible,
      Effect.catchCause(cause => Effect.logDebug(`question ${questions[0]?.id ?? '?'}: no timeline row (the threads plugin did not take the message)`, cause)),
    )

  /**
   * Closes the tool-call row `postAskRow` wrote once none of the ask's questions is open, and once whoever closes it: the
   * one that settles the last question, or the call of the next server, which may post the row only after the answer. A
   * call that stops while its question waits closes nothing, since another server may have gone on with the turn.
   */
  const closeAskRow = (question: Question) =>
    Effect.gen(function* () {
      const thread = question.threadId
      const callId = relayCallId(batchIdOf(question))
      if (thread === null || (yield* anchorsOfCall(thread, callId)).length === 0) return
      const asked = yield* siblingsOf(question)
      if (asked.some(each => each.status === 'open')) return
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      // The row is the asker's, whoever settles the question: written as the person who answered, it read as their message.
      const asker: Participant =
        invocation.participant.id === question.askedBy
          ? invocation.participant
          : { id: question.askedBy, kind: 'agent', onBehalfOf: { id: question.recipient, kind: 'human' } }
      yield* kernel
        .invoke(messagesSend, {
          thread,
          parts: [{ _tag: 'ToolResult', callId, output: { ...outcomeOf(asked) }, isError: false }],
          once: `${callId}:result`,
        })
        .pipe(withInvocation({ ...invocation, participant: asker }))
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${question.id}: its timeline row did not close`, cause)))

  /** Waits for the ask to settle and closes what shows it. */
  const waitAndClose = (questions: ReadonlyArray<Question>) =>
    wait(questions).pipe(
      Effect.tap(outcome =>
        Effect.all([told(questions.map(question => question.id)), closeRelay(questions, outcome), Effect.forEach(questions.slice(0, 1), closeAskRow)], {
          discard: true,
        }),
      ),
    )

  /** The person is asked now: the question is relayed to the top thread (a subagent's) and the thread's notice lists it. */
  const reachPerson = (questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const first = questions[0]
      if (first === undefined) return
      if (first.relayThreadId !== undefined) yield* postRelay(questions, relayPart(questions, first.threadId), relayCallId(batchIdOf(first)))
      yield* refreshNotice(first).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${first.id}: its notice was not refreshed`, cause)))
    })

  /**
   * Wakes the agent that delegated the asking thread with the questions, in its own thread: it answers them from its
   * context (`questions.answerSubagent`) or passes them up (`questions.escalate`). The turn runs on the
   * agent program that served that thread last: named by nobody, it is refused where no agent was picked. False when no turn
   * could start there.
   */
  const tellParent = (questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const first = questions[0]
      const held = first?.heldBy
      if (first === undefined || held === undefined) return false
      const kernel = yield* Kernel
      const from = first.threadTitle === undefined ? `thread ${first.threadId ?? '?'}` : `“${first.threadTitle}” (thread ${first.threadId ?? '?'})`
      const passed = first.escalation
      const text = [
        passed === undefined
          ? `[subagent question] Your subagent in ${from} asks:`
          : `[subagent question] A subagent below yours, in ${from}, asks (passed up${passed.reason === null ? '' : `: ${passed.reason}`}):`,
        ...questions.flatMap(question => [
          `- ${question.id}: ${question.question}`,
          ...question.options.map(
            option =>
              `    - ${option.label}${option.recommended === true ? ' (recommended)' : ''}${option.description === undefined ? '' : `: ${option.description}`}`,
          ),
        ]),
        `Answer each one you can from what you know with questions.answerSubagent (id, selected or custom), or pass them one level up with questions.escalate (id, reason): to the agent that delegated your thread, or to the user when none did. Without either, they go up in ${Math.max(0, Math.round((held.until - (yield* Clock.currentTimeMillis)) / 1_000))} s.`,
      ].join('\n')
      const last = yield* LastTurn.of(held.threadId)
      yield* kernel.invoke(agentRun, { ...nextTurnOf(held.threadId, Option.getOrUndefined(last)), message: { parts: [{ _tag: 'Text', text }] } })

      return true
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logWarning(`question ${questions[0]?.id ?? '?'}: the parent agent was not woken, so the person is asked`, cause).pipe(Effect.as(false)),
      ),
    )

  /**
   * The agent holding the questions could not or would not answer (`by`, with its `reason`), or its window passed: they go
   * one level up, to the agent that delegated its thread, which is woken with them. From the top of the chain, from an
   * agent that cannot be woken, or once the climb's time is spent, they go to the person, gathered into the top thread's
   * form with where they came from. One batch at a time: every question here shares its holder.
   */
  const passUp = (questions: ReadonlyArray<Question>, escalation: { readonly by: string; readonly reason: string | null }) =>
    Effect.gen(function* () {
      let held = questions.filter(question => question.status === 'open' && question.heldBy !== undefined)
      let passing = escalation
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each level is tried only when the one below could not be woken
      while (held.length > 0) {
        const first = held[0]!
        const at = yield* Clock.currentTimeMillis
        const ends = climbEnds(first)
        const above = first.heldBy === undefined || at >= ends ? null : ((yield* delegationChain(first.heldBy.threadId)).ancestors[0] ?? null)
        const raised: Array<Question> = []
        for (const question of held) {
          const stamped = { ...Struct.omit(question, ['heldBy']), escalation: { by: passing.by, at, reason: passing.reason } }
          const next: Question = above === null ? stamped : { ...stamped, heldBy: { threadId: above, until: Math.min(at + parentWindow * 1_000, ends) } }
          if (yield* release(next)) raised.push(next)
        }
        if (above === null) {
          yield* reachPerson(raised)
          return raised
        }
        if (yield* tellParent(raised)) return raised
        held = raised
        passing = { by: 'agent-loop', reason: 'the agent above could not be reached' }
      }

      return []
    })

  /**
   * A question nobody answered in time: its recommended choice is the answer when it has one, else it expires. The
   * settled question, or null when it settled meanwhile.
   */
  const expire = (question: Question, at: number, send?: Send) => {
    const recommended = recommendedLabels(question)
    const next: Question =
      recommended.length === 0
        ? { ...question, status: 'expired' }
        : {
            ...question,
            status: 'answered',
            answer: { selected: recommended, custom: null, by: 'agent-loop', at, via: 'recommended' },
          }
    return Effect.map(settle(next, 'open', undefined, next.status === 'answered' ? send : undefined), settled => (settled ? next : null))
  }

  /** What a `wait: false` ask answers at once: every question still open, and where its answer will arrive. */
  const detachedOutcome = (questions: ReadonlyArray<Question>): AskOutcome => ({
    questionId: questions[0]?.id ?? '',
    status: 'open',
    selected: [],
    custom: null,
    answers: questions.map(question => ({
      questionId: question.id,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      status: question.status,
      selected: question.answer?.selected ?? [],
      custom: question.answer?.custom ?? null,
    })),
    note: 'Stored for the user: their answer arrives in this thread as a message. Continue with what it does not block.',
  })

  const ask = (input: typeof questionsAsk.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const detached = input.wait === false
      const threadId = input.threadId ?? invocation.scope.thread ?? null
      if (input.threadId !== undefined && (yield* threadPresence(input.threadId)) === 'missing') {
        const bare = input.threadId.replace(/^thread-/u, '')
        return yield* new QuestionRefused({
          message: `no thread ${input.threadId} here, so nobody could read or answer the question`,
          hint:
            bare !== input.threadId && (yield* threadPresence(bare)) !== 'missing'
              ? `Pass threadId ${bare}: thread-${bare} is its workspace folder, not its id.`
              : 'Leave threadId out to ask in your own thread, or pick an id from `notre threads list`.',
        })
      }
      const forCall = yield* AskedForCall
      const key =
        forCall !== undefined && threadId !== null
          ? cliCallKey(threadId, forCall)
          : callKey({ runId: invocation.correlationId, threadId, questions: input.questions })
      const askedAt = yield* findAsk(threadId, input.questions)
      const known =
        forCall !== undefined && threadId !== null
          ? yield* byKey(key)
          : yield* questionsForKey({ runId: invocation.correlationId, threadId, questions: input.questions })
      if (known.length > 0) {
        for (const question of known) yield* (yield* QuestionStored)(question)
        if (detached) return detachedOutcome(known)
        const first = known[0]!
        // A server that died right after it stored the questions never showed them in the thread.
        if (threadId !== null && first.relayThreadId === undefined && (yield* anchorCount(first.id)) === 0)
          yield* askedAt === null
            ? postAskRow(known, threadId)
            : Effect.forEach(known, question => saveAnchor(question.id, askedAt.threadId, askedAt.callId, askedAt.messageId), { discard: true })

        return yield* waitAndClose(known)
      }
      const chain = settings.relayToParent === false || threadId === null ? null : yield* delegationChain(threadId)
      const relay = chain?.ancestors.at(-1) ?? null
      const parent = chain?.ancestors[0] ?? null
      const title = chain?.title ?? null
      const now = yield* Clock.currentTimeMillis
      const batchId = WallClock.randomId()
      // A subagent asks the agent that delegated its thread first: the person is asked only when that agent cannot answer.
      const timeout = (input.timeoutSeconds ?? defaultTimeout) * 1_000
      const onRunCard = yield* AskedOnRunCard
      const heldBy =
        parent === null ? undefined : { threadId: parent, until: Math.min(now + parentWindow * 1_000, climbEnds({ createdAt: now, expiresAt: now + timeout })) }
      const questions: ReadonlyArray<Question> = input.questions.map((asked, index) => ({
        id: index === 0 ? batchId : WallClock.randomId(),
        askedBy: invocation.participant.id,
        runId: invocation.correlationId,
        recipient: humanBehind(invocation.participant),
        threadId,
        ...(relay === null ? {} : { relayThreadId: relay }),
        ...(relay === null || title === null ? {} : { threadTitle: title }),
        ...(heldBy === undefined ? {} : { heldBy }),
        question: asked.question,
        ...(asked.header === undefined ? {} : { header: asked.header }),
        options: recommendedFirst(asked.options ?? []),
        multiSelect: asked.multiSelect ?? false,
        allowCustom: asked.allowCustom ?? true,
        preview: asked.preview ?? null,
        ...(input.questions.length > 1 ? { batch: { id: batchId, index, total: input.questions.length } } : {}),
        status: 'open',
        answer: null,
        links: [],
        ...(detached ? { detached: true } : {}),
        ...(onRunCard ? { onRunCard: true } : {}),
        createdAt: now,
        expiresAt: now + timeout,
      }))
      // A call that waits registers before its questions are visible: a sweep tick that found one open in a thread that
      // was archived, or in a thread id that does not exist, would withdraw it, and the ask would answer 'withdrawn'
      // instead of waiting for the person (`withdrawOpen` wakes `pending`). A `wait: false` ask waits for nothing, so the
      // sweep keeps deciding about it.
      const wake = yield* Deferred.make<void>()
      if (!detached) for (const question of questions) pending.set(question.id, wake)
      yield* transaction(
        Effect.forEach(
          questions,
          question =>
            Effect.andThen(
              insert(question, key),
              askedAt === null ? Effect.void : saveAnchor(question.id, askedAt.threadId, askedAt.callId, askedAt.messageId),
            ),
          { discard: true },
        ),
      ).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(storageFailure),
        Effect.onError(() => Effect.sync(() => questions.forEach(question => pending.delete(question.id)))),
      )
      yield* announce(questions)
      for (const question of questions) yield* (yield* QuestionStored)(question)
      if (heldBy === undefined) yield* reachPerson(questions)
      else if (!(yield* tellParent(questions))) yield* passUp(questions, { by: 'agent-loop', reason: 'the agent above could not be reached' })
      if (detached) return detachedOutcome(questions)
      if (relay === null && askedAt === null && threadId !== null) yield* postAskRow(questions, threadId)

      return yield* waitAndClose(questions)
    }).pipe(Effect.withSpan('question ask', { attributes: { questions: input.questions.length } }))

  /**
   * The turn that asked: `live` while its call may still hear the answer, `stopped` when somebody ended it, `ended` when it
   * is over otherwise, `none` when no run asked (an MCP client). A run that cannot be read counts as live: nothing is done
   * for it now, and the sweep looks again. `overAt`: since when it is over.
   */
  const askingTurn = (question: Question): Effect.Effect<AskingTurn, never, Kernel> =>
    question.runId === undefined
      ? Effect.succeed({ state: 'none' })
      : Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsGet, { runId: question.runId ?? '' })).pipe(
          Effect.map((run): AskingTurn => {
            if (run.state === 'cancelled') return { state: 'stopped', overAt: run.updatedAt }
            return RunStates.isTerminal(run.state) ? { state: 'ended', overAt: run.updatedAt } : { state: 'live' }
          }),
          Effect.catchTag('RunNotFound', () => Effect.succeed<AskingTurn>({ state: 'none' })),
          Effect.catchCause(() => Effect.succeed<AskingTurn>({ state: 'live' })),
        )

  const sendAnswers = (threadId: string, key: string, answers: ReadonlyArray<ReturnType<typeof QuestionAnswers.of>>) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invoke(messagesSend, {
        thread: threadId,
        once: key,
        parts: [
          { _tag: 'Extension', kind: QuestionAnswers.partKind, data: { answers } },
          { _tag: 'Text', text: QuestionAnswers.text(answers) },
        ],
      }),
    )

  /**
   * One message with these answers, stored once per `key`. When the thread already had that message without some of them
   * (another part of the send was told earlier), those get a message of their own.
   */
  const say = (threadId: string, key: string, asked: ReadonlyArray<Asked>): Effect.Effect<void, Effect.Error<ReturnType<typeof sendAnswers>>, Kernel> =>
    Effect.gen(function* () {
      const answers = asked.map(({ question, turn }) => QuestionAnswers.of(question, turn.overAt))
      const message = yield* sendAnswers(threadId, key, answers)
      const said = Option.getOrElse(QuestionAnswers.inMessage(message.parts), () => answers).map(answer => answer.questionId)
      const missed = asked.filter(({ question }) => !said.includes(question.id))
      const [first] = missed
      if (first !== undefined) yield* say(threadId, `${key}:${first.question.id}`, missed)
    })

  /**
   * The answers of one send that one thread waits for: one message, then one turn to read it. After a Stop, of the turn
   * that asked or of the thread's newest one, only an answer a person gave since starts that turn: an earlier one is
   * posted, and waits for the next turn.
   *
   * Told twice it says it once: the message is kept once per send, and a turn with nothing new to read is refused. So
   * answers whose server stopped in between are told again by the next sweep, of this server or of the one after it.
   */
  const tellThread = (threadId: string, send: string, questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const ids = questions.map(question => question.id)
      const asked = yield* Effect.forEach(questions, question => Effect.map(askingTurn(question), turn => ({ question, turn })))
      yield* say(threadId, `questions.answers:${send}`, asked)
      const last = Option.getOrUndefined(yield* LastTurn.of(threadId))
      const stoppedAt = last?.state === 'cancelled' ? last.updatedAt : 0
      const sinceStop = ({ question, turn }: Asked) =>
        question.status === 'answered' &&
        question.answer?.via === undefined &&
        (question.answer?.at ?? 0) >= Math.max(stoppedAt, turn.state === 'stopped' ? (turn.overAt ?? 0) : 0)
      const starts = asked.some(sinceStop) || (stoppedAt === 0 && asked.some(({ turn }) => turn.state !== 'stopped'))
      if (!starts) return yield* told(ids)
      // The person's press is answered once the answer is posted; starting the turn resolves routes and accounts, seconds on a busy host.
      yield* kernel.invoke(agentRun, nextTurnOf(threadId, last)).pipe(
        Effect.as(true),
        Effect.catchCause(cause =>
          Effect.logDebug(`thread ${threadId}: the answers are posted; no agent turn started`, cause).pipe(Effect.as(!leftToNextServer(cause))),
        ),
        Effect.flatMap(done => (done ? told(ids) : Effect.void)),
        Effect.ignore,
        Effect.forkIn(scope),
      )
    })

  /**
   * No call will return these answers of one send, so each asking thread gets its own as one message and one turn. An
   * answer the agent has heard meanwhile is left out. A skip alone tells a turn that is over nothing.
   */
  const deliver = (send: string, questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      if (questions.length === 0) return
      const owed = yield* sql`SELECT id FROM inbox_questions WHERE ${sql.in(
        'id',
        questions.map(question => question.id),
      )} AND tell_at IS NOT NULL`.pipe(Effect.flatMap(found => Schema.decodeUnknownEffect(QuestionIdRows)(found)))
      const unheard = questions.filter(question => owed.some(row => row.id === question.id))
      yield* Effect.forEach(
        Map.groupBy(unheard, question => question.threadId),
        ([threadId, asked]) => {
          const nobodyReads = told(asked.map(question => question.id))
          if (threadId === null || asked.every(question => question.status === 'skipped' && !outlivedItsCall(question))) return nobodyReads

          return tellThread(threadId, send, asked).pipe(
            // Nobody reads an answer there any more: it stays on the question.
            Effect.catchTags({ ThreadArchived: () => nobodyReads, ThreadNotFound: () => nobodyReads }),
            Effect.catchCause(cause =>
              Effect.logWarning(`thread ${threadId}: ${String(asked.length)} answers are stored, but the asking thread was not told`, cause),
            ),
          )
        },
        { discard: true },
      )
    }).pipe(Effect.catchCause(cause => Effect.logWarning('questions: the answers are stored, but the asking thread was not told', cause)))

  const staleQuestion = 'Has the thread already answered this question, or made it moot?'
  /** The last message of its thread each question was judged against: one judge call per question and thread state. */
  const judged = new Map<string, string>()
  /**
   * With `staleAdvice: 'decide'`, a question whose thread went on after it and has been quiet since is put to the judge:
   * the reason it is moot, or none while the thread may still need it. The judge only reads the thread; a fault abstains.
   */
  const mootReason = (question: Question, now: number) =>
    Effect.gen(function* () {
      if (settings.staleAdvice !== 'decide' || question.threadId === null) return Option.none<string>()
      const kernel = yield* Kernel
      if (!(yield* isLoaded(kernel, DecisionAdvice.id))) return Option.none<string>()
      const page = yield* kernel.invoke(messagesList, { thread: question.threadId, order: 'desc', limit: 20, view: 'text' })
      const since = page.messages.filter(message => message.at > question.createdAt).toReversed()
      const last = since.at(-1)
      const textOf = (message: (typeof since)[number]) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')
      if (last === undefined || now - last.at < sweepEvery || judged.get(question.id) === last.id) return Option.none<string>()
      if (!since.some(message => message.author.kind === 'agent' && textOf(message).trim() !== '')) return Option.none<string>()
      if (judged.size > 512) judged.clear()
      judged.set(question.id, last.id)
      const answer = yield* DecisionAdvice.ask(kernel, {
        question: staleQuestion,
        criteria:
          'A pass needs a message after the question that decides it (picks one of its options, or an equivalent) or makes it irrelevant (the work it was about finished, was dropped, or went another way). When the thread still waits on the answer, or it is unclear, it fails.',
        evidence: [
          `Question: ${question.question.slice(0, 2_000)}`,
          `Options: ${question.options.map(option => option.label).join(' | ') || '(free answer)'}`,
          'The thread since, oldest first:',
          since
            .map(message => `${message.author.kind}: ${textOf(message)}`)
            .join('\n')
            .slice(-8_000),
        ].join('\n'),
      }).pipe(
        Effect.timeoutOption('30 seconds'),
        Effect.catchCause(cause => Effect.logDebug(`question ${question.id}: the staleness advice abstained`, cause).pipe(Effect.as(Option.none<unknown>()))),
      )

      return Option.flatMap(answer, value =>
        Option.flatMap(DecisionAdvice.reasoned(value), verdict => (verdict.verdict === 'pass' ? Option.some(verdict.reason.slice(0, 300)) : Option.none())),
      )
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logDebug(`question ${question.id}: its thread was not read for staleness`, cause).pipe(Effect.as(Option.none<string>())),
      ),
    )
  const sweepEvery = settings.sweepMillis ?? 15_000
  const bootedAt = yield* Clock.currentTimeMillis

  /** Rewrites an open question with where it now waits (`relay_thread_id` too): false when it settled meanwhile. */
  const relocate = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json}, relay_thread_id = ${question.relayThreadId ?? null}
            WHERE id = ${question.id} AND status = 'open' RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
      Effect.tap(saved => (saved ? announce([question]) : Effect.void)),
    )

  /** Asked before questions climbed: no relay, no holder, never passed up, not yet kept for the person. */
  const isEarlier = (question: Question) =>
    question.relayThreadId === undefined && question.heldBy === undefined && question.escalation === undefined && question.waitsForPerson !== true

  /**
   * One batch asked before questions climbed and timed out. In an archived or gone thread it is withdrawn. Past its
   * timeout, a question a call waited on takes its recommended option; one asked with `wait: false` went to the person,
   * who held it past its timeout, so it stays theirs and shows in the top thread's form. Not yet timed out, a subagent's
   * question climbs from the agent that delegated its thread, as a new one does.
   */
  const earlierBatch = (batch: ReadonlyArray<Question>, now: number) =>
    Effect.gen(function* () {
      const first = batch[0]
      if (first === undefined) return []
      const presence = first.threadId === null ? 'unknown' : yield* threadPresence(first.threadId)
      if (presence === 'archived' || presence === 'missing') {
        const reason = presence === 'archived' ? 'the asking thread was archived' : 'the asking thread is gone'
        yield* Effect.forEach(batch, question => withdrawOpen(question, reason), { discard: true })
        return batch.map(question => ({ questionId: question.id, outcome: 'withdrawn' as const }))
      }
      const chain = settings.relayToParent === false || first.threadId === null ? null : yield* delegationChain(first.threadId)
      const relay = chain?.ancestors.at(-1)
      const parent = chain?.ancestors[0]
      const placed = (question: Question): Question =>
        relay === undefined ? question : { ...question, relayThreadId: relay, ...(chain?.title == null ? {} : { threadTitle: chain.title }) }
      if (now >= first.expiresAt) {
        const settles = (question: Question) => question.detached !== true && recommendedLabels(question).length > 0
        const send = yield* newSend
        const settled = yield* Effect.forEach(batch.filter(settles), question => expire(question, now, send))
        const answeredNow = settled.flatMap(question => (question === null ? [] : [question]))
        yield* Effect.forEach(answeredNow, question => closeRelay([question], outcomeOf([question])), { discard: true })
        yield* deliver(send.id, answeredNow)
        const kept = batch.filter(question => !settles(question)).map(question => ({ ...placed(question), waitsForPerson: true }))
        const relocated = yield* Effect.forEach(kept, relocate)
        if (relay !== undefined) yield* reachPerson(kept.filter((_, index) => relocated[index] === true))
        return batch.map(question => ({ questionId: question.id, outcome: settles(question) ? ('settled' as const) : ('keptWithPerson' as const) }))
      }
      if (parent === undefined) return batch.map(question => ({ questionId: question.id, outcome: 'unchanged' as const }))
      const heldBy = { threadId: parent, until: Math.min(now + parentWindow * 1_000, climbEnds(first)) }
      const climbing = batch.map(question => ({ ...placed(question), heldBy }))
      yield* Effect.forEach(climbing, relocate, { discard: true })
      if (!(yield* tellParent(climbing))) yield* passUp(climbing, { by: 'agent-loop', reason: 'the agent above could not be reached' })

      return batch.map(question => ({ questionId: question.id, outcome: 'climbing' as const }))
    })

  /**
   * Once per database, before the first sweep: the questions still open from before this process started, asked
   * before questions climbed, timed out and closed on their own, are brought under those rules (`earlierBatch`).
   * The outcome of each is stored with the pass, so it can be read back.
   */
  const earlierPass = Effect.gen(function* () {
    const ran = yield* sql<{ readonly total: number }>`SELECT COUNT(*) AS total FROM inbox_questions_earlier_pass`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorTotalRows)(found)),
      Effect.mapError(storageFailure),
    )
    if ((ran[0]?.total ?? 0) > 0) return
    const now = yield* Clock.currentTimeMillis
    const earlier = (yield* rows(
      sql<{
        readonly question: string
      }>`SELECT question FROM inbox_questions WHERE status = 'open' AND created_at < ${bootedAt} ORDER BY created_at ASC, rowid ASC`,
    )).filter(question => isEarlier(question) && !pending.has(question.id))
    const batches = new Map<string, Array<Question>>()
    for (const question of earlier) batches.set(batchIdOf(question), [...(batches.get(batchIdOf(question)) ?? []), question])
    const outcomes = (yield* Effect.forEach(batches.values(), batch => earlierBatch(batch, now))).flat()
    const counts: Record<string, number> = {}
    for (const each of outcomes) counts[each.outcome] = (counts[each.outcome] ?? 0) + 1
    yield* sql`INSERT INTO inbox_questions_earlier_pass (ran_at, summary) VALUES (${now}, ${JSON.stringify({ counts, outcomes })})`.pipe(
      Effect.mapError(storageFailure),
    )
    yield* Effect.logInfo('questions: the one-time pass over earlier questions ran', { counts })
  }).pipe(Effect.withSpan('questions earlier pass'))

  /**
   * The answers no agent heard within a minute: their server stopped before it told anyone, or the turn was stopped just
   * as the answer came. One server takes all of a send, by moving `tell_at` on. An answer whose turn still runs is left to
   * its call; one from no run, or older than a day, is not tried again.
   */
  const tellAgain = (now: number) =>
    Effect.gen(function* () {
      const due = yield* sql`SELECT tell_send FROM inbox_questions WHERE tell_at IS NOT NULL AND tell_at <= ${now} ORDER BY tell_at`.pipe(
        Effect.flatMap(found => Schema.decodeUnknownEffect(TellSendRows)(found)),
        Effect.mapError(storageFailure),
      )
      yield* Effect.forEach(
        new Set(due.map(row => row.tell_send)),
        send =>
          Effect.gen(function* () {
            const taken = yield* rows(
              sql<{ readonly question: string }>`UPDATE inbox_questions SET tell_at = ${now + tellAgainMillis}
                  WHERE tell_send = ${send} AND tell_at IS NOT NULL AND tell_at <= ${now} RETURNING question`,
            )
            const looked = yield* Effect.forEach(taken, question =>
              Effect.map(outlivedItsCall(question) ? Effect.succeed('ended' as const) : Effect.map(askingTurn(question), turn => turn.state), turn => ({
                question,
                turn,
              })),
            )
            const isOver = ({ question, turn }: (typeof looked)[number]) => turn === 'none' || now - (question.answer?.at ?? 0) > tellForMillis
            yield* told(looked.filter(isOver).map(each => each.question.id))
            yield* deliver(
              send,
              looked
                .filter(each => !isOver(each) && each.turn !== 'live')
                .map(each => each.question)
                .toSorted((a, b) => a.createdAt - b.createdAt || (a.batch?.index ?? 0) - (b.batch?.index ?? 0)),
            )
          }),
        { discard: true },
      )
    })

  /**
   * The open questions no call in this process waits on (a `wait: false` ask, or one whose call is gone): one whose
   * asking thread was archived or is gone is withdrawn, since nobody reads its answer there, and so is one the judge
   * reads as moot (`staleAdvice`). One past its
   * timeout takes its recommended option, posted to the asking thread when no call will return it; a `wait: false` one
   * without a recommended option stays with the person. A hold whose window passed goes one level up. A waiting call
   * keeps its own timers.
   */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* tellAgain(now)
    const open = (yield* rows(
      sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC`,
    )).filter(question => !pending.has(question.id))
    const presence = new Map(
      yield* Effect.forEach(new Set(open.flatMap(question => (question.threadId === null ? [] : [question.threadId]))), thread =>
        Effect.map(threadPresence(thread), state => [thread, state] as const),
      ),
    )
    const abandoned = open.filter(question => question.threadId !== null && ['archived', 'missing'].includes(presence.get(question.threadId) ?? 'unknown'))
    yield* Effect.forEach(
      abandoned,
      question => withdrawOpen(question, presence.get(question.threadId ?? '') === 'archived' ? 'the asking thread was archived' : 'the asking thread is gone'),
      { discard: true },
    )
    const moot = yield* Effect.forEach(
      open.filter(question => !abandoned.includes(question) && now < question.expiresAt),
      question => Effect.map(mootReason(question, now), reason => Option.map(reason, why => ({ question, why }))),
    )
    yield* Effect.forEach(
      moot.flatMap(found => Option.toArray(found)),
      found => withdrawOne(found.question, `the thread moved on: ${found.why}`),
      { discard: true },
    )
    const settledMoot = new Set(moot.flatMap(found => Option.toArray(Option.map(found, each => each.question.id))))
    const live = open.filter(question => !abandoned.includes(question) && !settledMoot.has(question.id))
    const timedOut = live.filter(
      question => question.waitsForPerson !== true && now >= question.expiresAt && (question.detached !== true || recommendedLabels(question).length > 0),
    )
    const send = yield* newSend
    const expired = yield* Effect.forEach(timedOut, question =>
      Effect.gen(function* () {
        const settled = yield* expire(question, now, question.detached === true ? send : undefined)
        if (settled !== null) yield* closeRelay([settled], outcomeOf([settled]))

        return settled
      }),
    )
    yield* deliver(
      send.id,
      expired.flatMap(question => (question?.detached === true && question.status === 'answered' ? [question] : [])),
    )
    const overdue = new Map<string, Array<Question>>()
    for (const question of live)
      if (!timedOut.includes(question) && question.heldBy !== undefined && now >= question.heldBy.until)
        overdue.set(batchIdOf(question), [...(overdue.get(batchIdOf(question)) ?? []), question])
    yield* Effect.forEach(overdue.values(), held => passUp(held, { by: 'agent-loop', reason: 'the agent holding it did not answer in time' }), {
      discard: true,
    })
  }).pipe(Effect.withSpan('questions sweep'))
  const handle = yield* KernelHandle
  yield* Effect.forkIn(
    Effect.flatMap(handle.ready, kernel =>
      Effect.andThen(
        earlierPass.pipe(
          Effect.tapCause(cause =>
            Effect.logWarning('questions: the pass over earlier questions failed; it retries before any sweep', { cause: String(cause) }),
          ),
          Effect.retry(Schedule.spaced(Duration.millis(sweepEvery))),
        ),
        sweep.pipe(
          Effect.catchCause(cause => Effect.logWarning('questions: the sweep failed; the next one retries', { cause: String(cause) })),
          repeatWhileCurrent(handle, Duration.millis(sweepEvery)),
        ),
      ).pipe(
        Effect.provideService(Kernel, kernel),
        withInvocation({ participant: { id: 'automation:questions-sweep', kind: 'automation' }, scope: {}, correlationId: 'questions-sweep' }),
      ),
    ),
    scope,
  )

  /** A question still waiting on its person is unfinished work: auto-archive would hide it. */
  const pendingHold = contribute(threadsArchiveHolds).finalize({
    name: 'questions-pending',
    map: (output, input) =>
      rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open'
            AND (thread_id = ${input.thread} OR relay_thread_id = ${input.thread}) ORDER BY created_at DESC LIMIT 1`,
      ).pipe(
        Effect.map(found => {
          const question = found[0]
          if (question === undefined) return output
          return {
            holds: [
              ...output.holds,
              {
                by: 'questions',
                reason: `question ${question.id.slice(0, 8)} waits for an answer: ${question.question.slice(0, 300)}`,
                hint: `Answer or skip it: notre questions answer ${question.id.slice(0, 8)}.`,
              },
            ],
          }
        }),
        Effect.catchTag('QuestionStorageFailure', error =>
          Effect.succeed({ holds: [...output.holds, { by: 'questions', reason: error.message.slice(0, 500), hint: error.hint }] }),
        ),
      ),
  })

  /**
   * A question is a person's decision, and only the person who can read the thread it waits in takes it: the members
   * plugin's `threads.access` is the read, asked as the caller itself, the same decision every other guarded call goes
   * through. Without it, any `@ui` holder (a device, a peer, an agent wearing a person's kind) would answer another
   * member's question by id alone. A question asked in no thread names no thread to read, and an installation without
   * the members plugin has no membership to decide on.
   */
  const readable = (question: Question) => (question.threadId === null ? Effect.void : readableThread(question.threadId, `question ${question.id}`))

  /** Whether the threads plugin holds `thread`: `unknown` without it, or when its storage fails. */
  const threadPresence = (thread: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (!(yield* isLoaded(kernel, threadsGet.id))) return 'unknown' as const
      return yield* kernel.invoke(threadsGet, { thread }).pipe(
        Effect.map(found => (found.archivedAt === null ? ('present' as const) : ('archived' as const))),
        Effect.catchTag('ThreadNotFound', () => Effect.succeed('missing' as const)),
        Effect.orElseSucceed(() => 'unknown' as const),
      )
    })

  const readableThread = (thread: string, what: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (!(yield* isLoaded(kernel, 'threads.access'))) return
      // A thread this installation does not hold has no membership to decide on, like a question asked in no thread.
      if ((yield* threadPresence(thread)) === 'missing') return
      const outcome = yield* Effect.result(kernel.invokeEncoded('threads.access', { thread }))
      const denied = Result.isFailure(outcome)
        ? Option.match(WireFailure(outcome.failure), {
            onNone: () => 'its access could not be read',
            onSome: failure => (failure._tag === 'OperationDenied' ? 'you may not read it' : `its access could not be read (${failure._tag})`),
          })
        : Option.match(ThreadRead(outcome.success), {
            onNone: () => 'its access answered an unexpected shape',
            onSome: read => (read.rights.includes('read') ? undefined : 'you hold no read right on it'),
          })
      if (denied === undefined) return
      return yield* new QuestionRefused({
        message: `only a person who can read thread ${thread} reads or answers ${what}: ${denied}`,
        hint: 'Answer it in the thread, or `notre questions answer` on the installation.',
      })
    })

  /**
   * The person's own reply, posted in the question's thread after it was asked, that the agent read as the answer; the
   * refusals name what is wrong with the message instead of trusting the caller's choice.
   */
  const replyOfPerson = (question: Question, messageId: string) =>
    Effect.gen(function* () {
      if (question.threadId === null)
        return yield* new QuestionRefused({
          message: `question ${question.id} was asked outside a thread, so it has no reply to confirm`,
          hint: 'Answer it with the choices.',
        })
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: question.threadId, order: 'desc', limit: 500 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      const message = page.messages.find(each => each.id === messageId)
      if (message === undefined)
        return yield* new QuestionRefused({
          message: `message ${messageId} is not among the last ${page.messages.length} messages of thread ${question.threadId}`,
          hint: 'Confirm a reply posted in the thread the question was asked in.',
        })
      if (message.author.kind !== 'human' || message.author.id !== question.recipient || message.onBehalfOf !== null)
        return yield* new QuestionRefused({
          message: `message ${messageId} is not the person's own reply: ${message.author.id} wrote it`,
          hint: 'Confirm a message the person wrote themselves.',
        })
      if (message.at < question.createdAt)
        return yield* new QuestionRefused({
          message: `message ${messageId} was posted before question ${question.id} was asked`,
          hint: 'Confirm a reply to the question.',
        })
      const used = yield* sql<{ readonly id: string }>`SELECT id FROM inbox_questions
            WHERE answered_from_message_id = ${messageId} AND id <> ${question.id} LIMIT 1`.pipe(
        Effect.flatMap(found => Schema.decodeUnknownEffect(QuestionIdRows)(found)),
        Effect.map(found => Option.fromUndefinedOr(found[0]?.id)),
        Effect.mapError(storageFailure),
      )
      if (Option.isSome(used))
        return yield* new QuestionRefused({
          message: `message ${messageId} already answers question ${used.value}`,
          hint: 'One reply answers one question: confirm another reply, or answer with the choices.',
        })
    })

  /** Settles an open question as withdrawn and returns its waiting call; null when it settled meanwhile. */
  const withdrawOpen = (question: Question, reason?: string) =>
    Effect.gen(function* () {
      const withdrawn: Question = reason === undefined ? { ...question, status: 'withdrawn' } : { ...question, status: 'withdrawn', withdrawnReason: reason }
      if (!(yield* settle(withdrawn, 'open'))) return null
      if (withdrawn.batch === undefined) yield* closeRelay([withdrawn], outcomeOf([withdrawn]))
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)

      return withdrawn
    })

  /** Withdraws this question only: the rest of its form stays open, and the form's relayed call closes with its last question. */
  const withdrawOne = (question: Question, reason?: string) =>
    Effect.gen(function* () {
      const withdrawn = yield* withdrawOpen(question, reason)
      if (withdrawn === null || withdrawn.batch === undefined) return withdrawn
      const form = yield* siblingsOf(withdrawn)
      if (form.every(row => row.status !== 'open')) yield* closeRelay(form, outcomeOf(form))

      return withdrawn
    })

  /**
   * The older open asks of the same question in the same thread, to the same person: once the newest is answered they
   * are withdrawn as `asked again`, so the agent that asked twice gets one answer and the person answers once.
   */
  const askedBefore = (question: Question) =>
    question.threadId === null
      ? Effect.succeed<ReadonlyArray<Question>>([])
      : Effect.map(
          rows(
            sql<{ readonly question: string }>`SELECT question FROM inbox_questions
                WHERE thread_id = ${question.threadId} AND recipient = ${question.recipient} AND status = 'open' AND id != ${question.id}`,
          ),
          found =>
            found.filter(
              each =>
                each.question === question.question &&
                each.createdAt <= question.createdAt &&
                // Two questions of one batch may share a prompt: they are one ask, not a repeat of each other.
                (question.batch === undefined || each.batch?.id !== question.batch.id),
            ),
        )

  /** Refuses an answer the question cannot take: a label it does not offer, two for one choice, or words it does not accept. */
  const checkChoice = (question: Question, selected: ReadonlyArray<string>, custom: string | null) =>
    Effect.gen(function* () {
      const unknown = selected.filter(label => !question.options.some(option => option.label === label))
      if (unknown.length > 0)
        return yield* new QuestionRefused({
          message: `not an option: ${unknown.join(', ')}`,
          hint: `Choose among: ${question.options.map(option => option.label).join(', ') || '(no options: answer with custom)'}.`,
        })
      if (!question.multiSelect && selected.length > 1)
        return yield* new QuestionRefused({ message: 'this question takes one choice', hint: 'Pass a single label in selected.' })
      if (custom !== null && !question.allowCustom)
        return yield* new QuestionRefused({ message: 'this question takes one of its options only', hint: 'Pass selected instead of custom.' })
    })

  /** Stores one answer; `tell`: no call returns it, so the asking thread still has to be told. */
  const recordAnswer = (input: typeof questionsAnswer.input.Type, send: Send) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind !== 'human' || invocation.participant.onBehalfOf !== undefined)
        return yield* new QuestionRefused({
          message: 'answering a question is a person’s decision: an agent, a service, a paired device or a peer does not answer for them',
          hint: 'Answer it in the thread, or `notre questions answer` on the installation.',
        })
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      yield* readable(question)
      // Confirming the same reply twice is the same answer: it returns what is stored instead of resuming twice.
      if (input.fromMessageId !== undefined && question.answer?.fromMessageId === input.fromMessageId) return { question, tell: false }
      // An identical resend (a retry after a refresh) is the same answer too: the stored answer comes back unchanged.
      const stored = question.answer
      if (stored != null) {
        const proposed = question.proposal?.messageId === input.fromMessageId ? question.proposal : undefined
        const askedSelected = [...(input.selected ?? (proposed === undefined || input.custom !== undefined ? [] : proposed.selected))].sort()
        const askedCustom =
          input.custom === undefined || input.custom === ''
            ? input.selected === undefined && input.custom === undefined && proposed !== undefined
              ? proposed.custom
              : null
            : input.custom
        const sameSelected =
          stored.selected.length === askedSelected.length && [...stored.selected].sort().every((label, index) => label === askedSelected[index])
        if (sameSelected && stored.custom === askedCustom && (stored.fromMessageId ?? undefined) === input.fromMessageId) return { question, tell: false }
      }
      const late = (question.status === 'expired' || (question.status === 'open' && question.detached === true)) && settings.lateAnswers !== false
      if (question.status !== 'open' && !late)
        return yield* new QuestionRefused({
          message: `question ${question.id} is already ${question.status}`,
          hint: 'Nothing to answer; ask the agent again in the thread if needed.',
        })
      const proposal = question.proposal?.messageId === input.fromMessageId ? question.proposal : undefined
      if (input.fromMessageId !== undefined) {
        if (proposal === undefined)
          return yield* new QuestionRefused({
            message: `message ${input.fromMessageId} is not the reply the agent proposed for question ${question.id}`,
            hint: 'Confirm the reply the question card offers, or answer with the choices.',
          })
        yield* replyOfPerson(question, input.fromMessageId)
      }
      // Confirming a proposed reply answers with what the agent read in it, unless the person changed the choice.
      const selected = input.selected ?? (proposal === undefined || input.custom !== undefined ? [] : proposal.selected)
      const custom =
        input.custom === undefined || input.custom === ''
          ? input.selected === undefined && input.custom === undefined && proposal !== undefined
            ? proposal.custom
            : null
          : input.custom
      yield* checkChoice(question, selected, custom)
      const recorded = {
        selected,
        custom,
        by: invocation.participant.id,
        at: yield* Clock.currentTimeMillis,
      }
      const answered: Question = {
        ...question,
        status: selected.length === 0 && custom === null ? 'skipped' : 'answered',
        answer: input.fromMessageId === undefined ? recorded : { ...recorded, fromMessageId: input.fromMessageId },
      }
      if (!(yield* settle(answered, question.status === 'expired' ? 'expired' : 'open', input.fromMessageId, send)))
        return yield* new QuestionRefused({
          message: `question ${question.id} was answered or expired meanwhile`,
          hint: 'Read it with `notre questions get`.',
        })
      if (late) return { question: answered, tell: true }
      const { state: turn } = yield* askingTurn(answered)
      const tell = turn === 'stopped' || turn === 'ended'
      if (tell) {
        const asked = yield* siblingsOf(answered)
        if (!asked.some(each => each.status === 'open')) yield* closeRelay(asked, outcomeOf(asked))
      }
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)
      yield* Effect.forEach(yield* askedBefore(answered), older => withdrawOpen(older, 'asked again'), { discard: true })

      return { question: answered, tell }
    })

  const answer = (input: typeof questionsAnswer.input.Type) =>
    Effect.gen(function* () {
      const send = yield* newSend
      const { question, tell } = yield* recordAnswer(input, send)
      if (tell) yield* deliver(send.id, [question])

      return question
    })

  /** Every answer is stored before any thread is told, so what was sent together arrives together. */
  const answerMany = (input: typeof questionsAnswerMany.input.Type) =>
    Effect.gen(function* () {
      const send = yield* newSend
      const recorded = yield* Effect.forEach(input.answers, each => Effect.map(Effect.result(recordAnswer(each, send)), result => ({ id: each.id, result })))
      yield* deliver(
        send.id,
        recorded.flatMap(({ result }) => (Result.isSuccess(result) && result.success.tell ? [result.success.question] : [])),
      )

      return {
        results: recorded.map(({ id, result }) =>
          Result.isSuccess(result)
            ? { id, question: result.success.question, refused: null }
            : { id, question: null, refused: { message: result.failure.message, hint: result.failure.hint } },
        ),
      }
    }).pipe(Effect.uninterruptible, Effect.withSpan('questions answer together', { attributes: { answers: input.answers.length } }))

  /**
   * The question a subagent asked, as the agent it waits on reads it: refused unless the caller is that agent. A CLI agent
   * (Claude Code, Codex) calls through notrecode's MCP server, so its turn arrives as `mcp`; the server takes the thread
   * from the owner's own credential, so a client outside that thread's turn has another thread or none.
   */
  const heldForCaller = (raw: string) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(raw))
      if (Option.isNone(found)) return yield* notFound(raw)
      const question = found.value
      if (question.status !== 'open')
        return yield* new QuestionRefused({ message: `question ${question.id} is already ${question.status}`, hint: 'Nothing to answer or pass up.' })
      const held = question.heldBy
      if (held === undefined)
        return yield* new QuestionRefused({
          message: `question ${question.id} already waits on the person`,
          hint: 'Only the person answers it now; continue with what it does not block.',
        })
      const { kind } = invocation.participant
      const agentTurn = kind === 'agent' || kind === 'mcp'
      if (!agentTurn || invocation.scope.thread !== held.threadId || humanBehind(invocation.participant) !== question.recipient)
        return yield* new QuestionRefused({
          message: `question ${question.id} waits on the agent of thread ${held.threadId}, acting for ${question.recipient}, that delegated the asking thread`,
          hint: 'Answer or pass it up from that thread’s turn.',
        })

      return { question, by: invocation.participant.id }
    })

  /** The parent agent answers its subagent's question from its own context: the person is never asked. */
  const answerSubagent = (input: typeof questionsAnswerSubagent.input.Type) =>
    Effect.gen(function* () {
      const held = yield* heldForCaller(input.id)
      const question = held.question
      const selected = input.selected ?? []
      const custom = input.custom === undefined || input.custom === '' ? null : input.custom
      if (selected.length === 0 && custom === null)
        return yield* new QuestionRefused({
          message: 'an empty answer is a skip, and only the person skips a question',
          hint: 'Pass selected or custom, or pass it up with questions.escalate.',
        })
      yield* checkChoice(question, selected, custom)
      const answered: Question = {
        ...question,
        status: 'answered',
        answer: { selected, custom, by: held.by, at: yield* Clock.currentTimeMillis, via: 'parent' },
      }
      if (!(yield* settle(answered, 'held')))
        return yield* new QuestionRefused({
          message: `question ${question.id} was answered or passed up to the person meanwhile`,
          hint: 'Read it with `notre questions get`.',
        })
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)

      return answered
    })

  /** The parent agent passes its subagent's question up to the person, with every question of the same ask it still holds. */
  const escalate = (input: typeof questionsEscalate.input.Type) =>
    Effect.gen(function* () {
      const held = yield* heldForCaller(input.id)
      const asked = (yield* siblingsOf(held.question)).filter(question => question.status === 'open' && question.heldBy !== undefined)
      const raised = yield* passUp(asked, { by: held.by, reason: input.reason === undefined || input.reason === '' ? null : input.reason })
      for (const question of raised) {
        const waiter = pending.get(question.id)
        if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)
      }

      return raised
    })

  /**
   * The agent reads one of the person's messages as an answer: it is stored as a proposal and nothing else changes. A
   * claim over a message is not the answer, so the question stays open and no run is woken until the person confirms it.
   */
  const proposeAnswer = (input: typeof questionsProposeAnswer.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind === 'human')
        return yield* new QuestionRefused({
          message: 'a proposal is the agent’s reading of a reply: a person answers with `questions.answer` instead',
          hint: `Answer it: notre questions answer ${input.id}.`,
        })
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      if (question.status !== 'open')
        return yield* new QuestionRefused({
          message: `question ${question.id} is ${question.status}: only an open question takes a proposed answer`,
          hint: 'Ask the agent again if the decision still matters.',
        })
      yield* replyOfPerson(question, input.messageId)
      const selected = input.selected ?? []
      const unknown = selected.filter(label => !question.options.some(option => option.label === label))
      if (unknown.length > 0)
        return yield* new QuestionRefused({
          message: `not an option: ${unknown.join(', ')}`,
          hint: `Choose among: ${question.options.map(option => option.label).join(', ') || '(no options: propose custom)'}.`,
        })
      if (!question.multiSelect && selected.length > 1)
        return yield* new QuestionRefused({ message: 'this question takes one choice', hint: 'Pass a single label in selected.' })
      const custom = input.custom === undefined || input.custom === '' ? null : input.custom
      if (custom !== null && !question.allowCustom)
        return yield* new QuestionRefused({ message: 'this question takes one of its options only', hint: 'Propose selected instead of custom.' })
      const proposed: Question = {
        ...question,
        proposal: { messageId: input.messageId, selected, custom, by: invocation.participant.id, at: yield* Clock.currentTimeMillis },
      }
      if (!(yield* saveOpen(proposed)))
        return yield* new QuestionRefused({ message: `question ${question.id} was answered meanwhile`, hint: 'Read it with `notre questions get`.' })

      return proposed
    })

  /** The agent cancels its own open question: the record stays as `withdrawn`, and the waiting call returns at once. */
  const withdraw = (input: typeof questionsWithdraw.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const agentAsked = invocation.participant.id === question.askedBy
      const personWaits =
        invocation.participant.kind === 'human' && invocation.participant.onBehalfOf === undefined && humanBehind(invocation.participant) === question.recipient
      if (!agentAsked && !personWaits)
        return yield* new QuestionRefused({
          message: `question ${question.id} waits on ${question.recipient}: only the agent that asked it, or that person, withdraws it`,
          hint: 'Answer it instead, or ask the agent to withdraw it.',
        })
      if (question.status !== 'open')
        return yield* new QuestionRefused({
          message: `question ${question.id} is already ${question.status}`,
          hint: 'Nothing to withdraw; read it with `notre questions get`.',
        })
      const withdrawn = yield* withdrawOne(question)
      if (withdrawn === null)
        return yield* new QuestionRefused({ message: `question ${question.id} changed meanwhile`, hint: 'Read it with `notre questions get`.' })
      // A Skip settles the repeated ask the way an answer does: the person decided it once, for every copy.
      if (input.skipped === true) yield* Effect.forEach(yield* askedBefore(withdrawn), older => withdrawOpen(older, 'asked again'), { discard: true })

      return withdrawn
    })

  /**
   * Appends a typed link by explicit id (`plugins/agent-loop/README.md` op 5): the record never reads a
   * commit's trailers to find it, and stores no proof of its own, so a commit link stays a claim the workstream ledger
   * may prove on trunk. The same kind and value twice is the link already there.
   */
  const link = (input: typeof questionsLink.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const value = input.value.trim()
      const problem = linkValueProblem(input.kind, value)
      if (problem !== undefined)
        return yield* new QuestionRefused({
          message: `a ${input.kind} link to ${value} is not shaped like one: ${problem}`,
          hint: 'Pass the id itself, not a URL or a sentence.',
        })
      if (question.links.some(each => each.kind === input.kind && each.value === value)) return question
      const added: WorkLink = { kind: input.kind, value, by: invocation.participant.id, at: yield* Clock.currentTimeMillis }
      const labelled: WorkLink = input.label === undefined || input.label === '' ? added : { ...added, label: input.label }
      const linked: Question = { ...question, links: [...question.links, labelled] }
      if (!(yield* save(linked)))
        return yield* new QuestionRefused({ message: `question ${question.id} disappeared meanwhile`, hint: 'List questions with `notre questions list`.' })

      return linked
    })

  /** Removes one link: the person may remove any, an agent only a link it added itself. */
  const unlink = (input: typeof questionsUnlink.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const value = input.value.trim()
      const held = question.links.find(each => each.kind === input.kind && each.value === value)
      if (held === undefined)
        return yield* new QuestionRefused({
          message: `question ${question.id} holds no ${input.kind} link to ${value}`,
          hint: 'Read its links with `notre questions get`.',
        })
      const person = invocation.participant.kind === 'human' && invocation.participant.onBehalfOf === undefined
      if (!person && held.by !== invocation.participant.id)
        return yield* new QuestionRefused({
          message: `a ${input.kind} link to ${value} was added by ${held.by}: only that agent or the person removes it`,
          hint: 'Ask the person, or link another id.',
        })
      const unlinked: Question = { ...question, links: question.links.filter(each => each !== held) }
      if (!(yield* save(unlinked)))
        return yield* new QuestionRefused({ message: `question ${question.id} disappeared meanwhile`, hint: 'List questions with `notre questions list`.' })

      return unlinked
    })

  /** The questions a `questions.ask` tool call asked: its run and question texts are in the thread's model message. */
  const byCall = (threadId: string, callId: string) =>
    Effect.gen(function* () {
      // A CLI's own tool call (Claude Code's AskUserQuestion) names its questions by its id: no message, text or run to match.
      const cliAsked = yield* byKey(cliCallKey(threadId, callId))
      if (cliAsked.length > 0) return cliAsked
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: threadId, order: 'desc', limit: 200 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      for (const message of page.messages)
        for (const part of message.parts)
          if (part._tag === 'ToolCall' && part.callId === callId) {
            const asked = decodeAskedInput(part.input)
            const stamp = message.parts.flatMap(each =>
              each._tag === 'Extension' && each.kind === 'agent.step' ? Option.toArray(decodeStepStamp(each.data)) : [],
            )
            const runId = stamp[0]?.runId ?? message.correlationId.split('/')[0] ?? ''
            const askedInThread = (question: Question) => question.threadId === threadId || question.relayThreadId === threadId
            if (Option.isSome(asked)) {
              const explicit = askedBatchId(asked.value)
              if (explicit !== undefined) {
                const found = yield* byId(explicit)
                return Option.isSome(found) && askedInThread(found.value) ? yield* siblingsOf(found.value) : []
              }
              return (yield* questionsForKey({ runId, threadId, questions: askedTexts(asked.value) })).filter(askedInThread)
            }
          }

      return []
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Question> => []))

  /**
   * The one list (`plugins/agent-loop/README.md` op 7): this plugin's questions only, because the
   * workstream plugin appends its ask rows through `contribute(questions.board)` — its own ledger, one place to read,
   * and the list is the questions alone when that plugin is off.
   */
  const board = (input: typeof questionsBoard.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = humanBehind(invocation.participant)
      const status = input.status ?? 'all'
      const limit = input.limit ?? 100
      const threadId = input.threadId ?? null
      const found = yield* rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions
            WHERE (${threadId} IS NULL OR thread_id = ${threadId} OR relay_thread_id = ${threadId})
              AND (${status} = 'all' OR status = ${status})
              AND (${threadId} IS NOT NULL OR recipient = ${recipient})
            ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
      )
      const places = threadId === null ? new Map<string, { readonly messageId: string; readonly callId: string }>() : yield* anchorsOfThread(threadId)

      const direction = input.direction ?? 'all'
      const asked = direction === 'me-asked' ? [] : found.map(question => ({ ...questionRowOf(question), anchor: places.get(question.id) ?? null }))
      return questionBoardOf(asked, { now: yield* Clock.currentTimeMillis, viewer: recipient })
    })

  const get = (input: typeof questionsGet.input.Type) =>
    Effect.gen(function* () {
      if (input.id !== undefined) {
        const found = yield* byId(yield* resolveId(input.id))
        if (Option.isNone(found)) return yield* notFound(input.id)
        yield* readable(found.value)
        return found.value
      }
      if (input.threadId === undefined || input.callId === undefined)
        return yield* new QuestionRefused({ message: 'name a question', hint: 'Pass id, or threadId and callId.' })
      const anchored = yield* anchorOfCall(input.threadId, input.callId)
      if (Option.isSome(anchored)) {
        const found = yield* byId(anchored.value)
        if (Option.isSome(found)) {
          yield* readable(found.value)
          return found.value
        }
      }
      const found = yield* byCall(input.threadId, input.callId)
      if (found[0] !== undefined) {
        yield* readable(found[0])
        return found[0]
      }
      return yield* notFound(`for call ${input.callId}`)
    })

  const batch = (input: typeof questionsBatch.input.Type) =>
    Effect.gen(function* () {
      const anchored = yield* anchorsOfCall(input.threadId, input.callId)
      if (anchored.length > 0) {
        const found = yield* byId(anchored[0]!)
        if (Option.isSome(found)) {
          yield* readable(found.value)
          return yield* siblingsOf(found.value)
        }
      }
      const found = yield* byCall(input.threadId, input.callId)
      if (found[0] !== undefined) {
        yield* readable(found[0])
        return found
      }
      return yield* notFound(`for call ${input.callId}`)
    })

  /**
   * The questions open now, then each write. It subscribes before it reads: a page that read its questions first and
   * watches next would otherwise never hear of one asked between the two (an agent asks at once in a new thread).
   */
  const openThenWrites = (open: ReturnType<typeof rows>) =>
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changes)
      const found = yield* open

      return Stream.concat(Stream.fromIterable(found.map(changeOf)), Stream.fromSubscription(subscription))
    })

  /** One thread's question writes, for a reader of that thread, or every question waiting on the caller without a thread. */
  const watch = (input: typeof questionsWatch.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const threadId = input.threadId
        if (threadId === undefined) {
          const invocation = yield* CurrentInvocation
          const recipient = humanBehind(invocation.participant)
          const mine = sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ${recipient}`

          return (yield* openThenWrites(rows(mine))).pipe(Stream.filter(change => change.recipient === recipient))
        }
        yield* readableThread(threadId, `the questions of thread ${threadId}`)
        const shown = sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open'
            AND (thread_id = ${threadId} OR relay_thread_id = ${threadId})`

        return (yield* openThenWrites(rows(shown))).pipe(Stream.filter(change => change.threads.includes(threadId)))
      }),
    )

  /** The thread's one form: what waits on the person there, oldest ask first, its own and what its subagents passed up. */
  const pendingIn = (input: typeof questionsPending.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      yield* readableThread(input.threadId, `the questions of thread ${input.threadId}`)
      // A batch's rows are inserted together in ask order, so the row order is the ask order even within one millisecond.
      const found = yield* rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open'
            AND recipient = ${humanBehind(invocation.participant)}
            AND (thread_id = ${input.threadId} OR relay_thread_id = ${input.threadId})
            ORDER BY created_at ASC, rowid ASC`,
      )

      return found.filter(question => question.heldBy === undefined)
    })

  const list = (input: typeof questionsList.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = humanBehind(invocation.participant)
      const status = input.status ?? 'open'
      const limit = input.limit ?? 50
      const threadId = input.threadId ?? null
      return yield* rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE recipient = ${recipient}
              AND (${status} = 'all' OR status = ${status}) AND (${threadId} IS NULL OR thread_id = ${threadId} OR relay_thread_id = ${threadId})
              ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
      )
    })

  return [
    answerTitles,
    contribute(questionsAsk).impl({ name: 'sqlite', strength: 'default', run: ask }),
    contribute(questionsAnswer).impl({ name: 'sqlite', strength: 'default', run: answer }),
    contribute(questionsAnswerMany).impl({ name: 'sqlite', strength: 'default', run: answerMany }),
    contribute(questionsProposeAnswer).impl({ name: 'sqlite', strength: 'default', run: proposeAnswer }),
    contribute(questionsWithdraw).impl({ name: 'sqlite', strength: 'default', run: withdraw }),
    contribute(questionsLink).impl({ name: 'sqlite', strength: 'default', run: link }),
    contribute(questionsUnlink).impl({ name: 'sqlite', strength: 'default', run: unlink }),
    contribute(questionsGet).impl({ name: 'sqlite', strength: 'default', run: get }),
    contribute(questionsBatch).impl({ name: 'sqlite', strength: 'default', run: batch }),
    contribute(questionsPending).impl({ name: 'sqlite', strength: 'default', run: pendingIn }),
    contribute(questionsAnswerSubagent).impl({ name: 'sqlite', strength: 'default', run: answerSubagent }),
    contribute(questionsEscalate).impl({ name: 'sqlite', strength: 'default', run: escalate }),
    contribute(questionsWatch).impl({ name: 'pubsub', run: watch }),
    contribute(questionsList).impl({ name: 'sqlite', strength: 'default', run: list }),
    contribute(questionsBoard).impl({ name: 'sqlite', strength: 'default', run: board }),
    whenLoaded(pendingHold),
    DecisionCallers.declare({
      plugin: 'agent-loop',
      callers: [
        {
          id: 'stale-question',
          operation: questionsAsk.id,
          question: staleQuestion,
          setting: 'agent-loop.questions.staleAdvice',
          active: settings.staleAdvice === 'decide',
        },
      ],
    }),
    contributeUi({
      plugin: 'agent-loop',
      part: 'questions',
      entries: [
        questionsPanel,
        questionsCard,
        askToolView,
        askUserQuestionView,
        questionTimelineCard,
        askUserQuestionTimelineCard,
        questionDockItem,
        questionStatusItem,
        questionBand,
        answersRecordItem,
      ],
    }),
    whenLoaded(exposures),
  ]
})
