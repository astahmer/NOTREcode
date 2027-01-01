import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import type { WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Participant, withInvocation, Participants } from '@notrecode/kernel/invocation'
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
import { CurrentRunScope } from '@notrecode/runs/scope'
import { actingForTurn } from '@notrecode/runs/turn-user'
import { type Migration, migrate, transaction } from '@notrecode/storage'
import { type MessagePart, messagesList, messagesSend, threadsArchiveHolds, threadsGet, threadsTree } from '@notrecode/threads/contracts'
import { type AnswerFile, maxAnswerFiles } from '@notrecode/threads/contracts/answer-files'
import { Cause, Clock, Context, Deferred, Duration, Effect, Option, PubSub, Result, Schedule, Schema, Scope, Semaphore, Stream, Struct } from 'effect'
import { agentRun } from './contracts.ts'
import { LastTurn, nextTurnOf } from './last-turn.ts'
import { turnClosedTo } from './own-turn.ts'
import { QuestionNotices } from './notification.ts'
import {
  askToolView,
  askUserQuestionTimelineCard,
  askUserQuestionView,
  questionsCard,
  answersRecordItem,
  subagentQuestionItem,
  questionBand,
  reviewBand,
  waitingBand,
  questionDockItem,
  questionStatusItem,
  questionWaitingItem,
  questionsPanel,
  reviewsPanel,
  questionTimelineCard,
} from './ui-metadata.ts'
import { answerTitles } from './answer-titles.ts'
import { imageSizeOf } from '@notrecode/runtime-contracts/image-size'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { Refusal } from './refusal.ts'
import {
  type AskAnswer,
  type AskedPicture,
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
  questionsMarkMockup,
  questionsReviewed,
  questionsMark,
  questionsSendMockup,
  questionsSendReview,
  questionsReplacePicture,
  questionsWaiting,
  type ReviewChange,
  VisualReviews,
  questionsList,
  questionsProposeAnswer,
  QuestionStored,
  AskedOnRunCard,
  AskedForCall,
  questionsUnlink,
  questionsWithdraw,
  QuestionsOptions,
  QuestionStorageFailure,
  PictureSizes,
  linkValueProblem,
  recommendedLabels,
  type WorkLink,
} from './question-contracts.ts'
import { type Mockup, Mockups } from './mockup-contracts.ts'
import { QuestionPictures } from './question-pictures.ts'
import { partKinds } from './history.ts'
import { QuestionAnswers } from './question-answers.ts'
import { SubagentQuestions } from './subagent-question.ts'
import { historyStatuses, QuestionBoardRows, questionBoardOf, questionRowOf } from './question-board.ts'
import { threadsInProject, unreadableThreadsOf } from './question-readable.ts'
import { questionsWaitingImpl } from './question-waiting.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The seq of the last message a CLI turn had read when it made its `questions.ask`: the question's row in the thread
 * says so. 0, for every other caller, says the row answers no message.
 */
export const AskedHavingRead = Context.Reference<number>('notrecode/agent-loop/AskedHavingRead', { defaultValue: () => 0 })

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
  {
    id: '008-questions-reviews',
    // Visual reviews are few among the questions: the sweep and `questions.reviewed` read only them. Both repeat this
    // condition word for word, or SQLite does not use the index.
    // migration-guard-allow: building it over the 79 questions of a busy installation takes 0.2 ms in memory (2026-12-25), once
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX inbox_questions_reviews ON inbox_questions (status) WHERE instr(question, '"review":') > 0`),
    ),
  },
  {
    // The questions board counts and pages one person's rows (`recipient`) or one thread's (`thread_id`, `relay_thread_id`)
    // by status: these three let those reads answer from the index, without opening the stored questions.
    // migration-guard-allow: building the three over 20,000 made-up questions takes 43 ms in memory (2026-12-28), once
    id: '009-questions-board-scopes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE INDEX inbox_questions_recipient_status ON inbox_questions (recipient, status, thread_id)`,
          sql`CREATE INDEX inbox_questions_thread_status ON inbox_questions (thread_id, status)`,
          sql`CREATE INDEX inbox_questions_relay_status ON inbox_questions (relay_thread_id, status)`,
        ]),
      ),
    ),
  },
  {
    // Restart and sweep reads have no recipient or thread. SQLite breaks creation time ties by rowid.
    // migration-guard-allow: building it over 20,000 made-up questions takes 4 ms in memory (2026-12-31), once
    id: '010-questions-open',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE INDEX inbox_questions_open ON inbox_questions (created_at) WHERE status = 'open'`),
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
const WaitedRows = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String }))
const decodeQuestion = Schema.decodeUnknownEffect(QuestionJson)
const encodeQuestion = Schema.encodeEffect(QuestionJson)
const AskedQuestionText = Schema.Struct({
  question: Schema.String,
  /** A visual review's changes: they tell its call from another one with the same words (`callKey`). */
  /** A mockup set's page and decisions, for the same reason. */
  mockup: Schema.optionalKey(
    Schema.Struct({
      page: Schema.optionalKey(Schema.String),
      follows: Schema.optionalKey(Schema.String),
      decisions: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, page: Schema.optionalKey(Schema.String) })),
        }),
      ),
    }),
  ),
  review: Schema.optionalKey(
    Schema.Struct({
      changes: Schema.Array(
        Schema.Struct({
          title: Schema.String,
          after: Schema.String,
          before: Schema.optionalKey(Schema.String),
          note: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
})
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
const askedTexts = (input: AskedInput): ReadonlyArray<typeof AskedQuestionText.Type> =>
  'questions' in input ? input.questions : [{ question: input.question }]
const askedBatchId = (input: AskedInput): string | undefined => ('questions' in input ? (input.questionIds?.[0] ?? input.questionId) : input.questionId)
/** `threads.access` answers the caller's rights on a thread; answering a question needs the `read` one. */
const ThreadRead = Schema.decodeUnknownOption(Schema.Struct({ rights: Schema.Array(Schema.String) }))
/** A kernel call by id answers its errors as `unknown`: the tag is parsed once, never cast to a domain type. */
const WireFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))
/** The agent loop stamps each step's messages with its run (`agent.step`); the call's run is the asking call's correlation. */
const decodeStepStamp = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

const fnv1a = (text: string) => ContentHash.of(text).toString(16)

type AskedReview = (typeof questionsAsk.input.Type)['questions'][number]['review']

/** What tells one ask from another: its words, and for a visual review the pictures it shows. */
type AskedText = typeof AskedQuestionText.Type
const decodeHeld = Schema.decodeUnknownEffect(Schema.Struct({ ids: Schema.Array(Schema.String) }))
const decodePictureBytes = Schema.decodeUnknownEffect(Schema.Struct({ base64: Schema.String }))
/** A picture says its size in its first bytes; a JPEG may put a camera's notes before it. */
const pictureHead = 262_144

const askedPicture = (title: string, base64: string): Option.Option<AskedPicture> => {
  const head = base64.length <= pictureHead ? base64 : base64.slice(0, pictureHead)
  const size = Result.getOrUndefined(Result.map(Base64.decode(head), imageSizeOf))
  return size === undefined || size.width < 1 || size.height < 1
    ? Option.none()
    : Option.some({ title, width: size.width, height: size.height, small: PictureSizes.small(size) })
}
const decodePicture = Schema.decodeUnknownEffect(Schema.Struct({ artifact: Schema.Struct({ id: Schema.String, mediaType: Schema.String }) }))

/** A question's words, with what tells a visual review or a mockup set from another one of the same words. */
const shownParts = ({ question, review, mockup }: AskedText) => {
  if (review !== undefined) return [question.trim(), ...review.changes.map(each => [each.title, each.after, each.before ?? '', each.note ?? ''])]
  if (mockup !== undefined)
    return [
      question.trim(),
      mockup.page ?? '',
      mockup.follows ?? '',
      ...mockup.decisions.map(each => [each.id, each.title, ...each.options.map(option => [option.id, option.label, option.page ?? ''])]),
    ]

  return question.trim()
}

/**
 * The same tool call asked again (a turn resumed after a restart re-runs its unfinished call) finds its question by this
 * key instead of asking twice: the call's run, its thread and the question text.
 */
const callKey = (input: { readonly runId: string; readonly threadId: string | null; readonly questions: ReadonlyArray<AskedText> }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(JSON.stringify(input.questions.map(shownParts)))}`
/** The key of the questions a CLI asked for its own tool call (`AskedForCall`): that call's row reads them by its id. */
const cliCallKey = (threadId: string, callId: string) => `call:${threadId}:${callId}`
/** The key older single-question rows were stored under, so a resumed call still finds its question after the change. */
const legacyCallKey = (input: { readonly runId: string; readonly threadId: string | null; readonly question: string }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(input.question.trim())}`

const humanBehind = (participant: Participant): string =>
  participant.kind === 'human' ? participant.id : participant.onBehalfOf === undefined ? 'local' : humanBehind(participant.onBehalfOf)

/** Wakes a waiting `questions.ask` in this process at once; another process's answer is found by the shared look (`lookElsewhere`). */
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
      operation: questionsMark.id,
      cli: { positional: ['id'], flags: { change: 'change' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsSendReview.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsMarkMockup.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsSendMockup.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsReplacePicture.id,
      cli: { positional: ['id'], flags: { change: 'change', why: 'why' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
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
      render: {
        _tag: 'Text',
        lines: [
          '{status} · asked by {askedBy}',
          '{question}',
          { each: 'options', lines: ['  - {label}[[: {description}]]'] },
          '[[→ {answer.selected|join:, }]][[ “{answer.custom}”]]',
        ],
      },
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
    {
      _tag: 'Internal',
      operation: questionsWaiting.id,
      reason: 'the count the Status row of a thread draws; questions.pending and questions.board are the exposed reads of what waits',
    },
    {
      _tag: 'Internal',
      operation: questionsReviewed.id,
      reason: 'a clean-up asks it before it deletes pictures; questions.get is the exposed read of one visual review and its answer',
    },
  ],
})

/**
 * Questions with choices that wait for the person's answer, stored in SQLite and shown as an inbox row (when the inbox is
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
  const deadline = (question: Pick<Question, 'expiresAt'>) => question.expiresAt ?? Number.POSITIVE_INFINITY
  /** Agents hold a question for half its timeout at most, so the person still sees it before a timeout answers it. */
  const climbEnds = (question: { readonly createdAt: number; readonly expiresAt: number | null }) =>
    question.createdAt + Math.floor((deadline(question) - question.createdAt) / 2)
  const changes = yield* PubSub.unbounded<{ readonly questionId: string; readonly threads: ReadonlyArray<string>; readonly recipient: string }>()
  /** Which threads show a question now: the asking one, where it is relayed, who holds it. */
  const changeOf = (question: Question) => ({
    questionId: question.id,
    threads: [question.threadId, question.relayThreadId, question.heldBy?.threadId].flatMap(thread => (thread == null ? [] : [thread])),
    recipient: question.recipient,
  })
  /** Tells `questions.watch` that these questions were written. */
  const announce = (questions: ReadonlyArray<Question>) => Effect.forEach(questions, question => PubSub.publish(changes, changeOf(question)), { discard: true })
  const lookEvery = Duration.millis(settings.pollMillis ?? 1_000)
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
  const questionsForKey = (input: { readonly runId: string; readonly threadId: string | null; readonly questions: ReadonlyArray<AskedText> }) =>
    Effect.gen(function* () {
      const found = yield* byKey(callKey(input))
      if (found.length > 0 || input.questions.length !== 1) return found
      const first = input.questions[0]

      return first === undefined || first.review !== undefined || first.mockup !== undefined
        ? found
        : yield* byKey(legacyCallKey({ runId: input.runId, threadId: input.threadId, question: first.question }))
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
  /**
   * What a rewrite of a whole record stores: everything of `json` but the answers of a review or a mockup set, which only their
   * own operations write. A link or a proposal read before the person marked a change would otherwise put the older answers back.
   */
  const keepingAnswers = (json: string) =>
    sql`CASE WHEN json_type(question, '$.review') IS NOT NULL THEN json_set(${json}, '$.review', json_extract(question, '$.review'))
             WHEN json_type(question, '$.mockup') IS NOT NULL THEN json_set(${json}, '$.mockup', json_extract(question, '$.mockup'))
             ELSE ${json} END`
  const settle = (question: Question, from: 'open' | 'expired' | 'held' = 'open', fromMessageId?: string, send?: Send) =>
    Effect.flatMap(
      encodeQuestion(question),
      // `held`: still open and still with the parent agent, so a parent's answer never overtakes a pass-up to the person.
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET status = ${question.status}, question = ${keepingAnswers(json)},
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
      json => sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${keepingAnswers(json)} WHERE id = ${question.id} RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
    )
  /** Hands a question the parent agent held to the person: false when it settled or was passed up meanwhile. */
  const release = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${keepingAnswers(json)}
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
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${keepingAnswers(json)}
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
    ...(question.answer?.attachments === undefined ? {} : { attachments: question.answer.attachments }),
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
      const refusal = Refusal.said(head)
      const chosen = `${selected.length === 0 ? '' : `: ${selected.join(', ')}`}${custom === null ? '' : ` (“${custom}”)`}`
      const answeredNotes = {
        person: `The person answered${chosen}.`,
        parent: `Your parent agent answered${chosen}.`,
        recommended: `No answer before the timeout, so your recommended choice was applied${chosen}.`,
      }
      const notes = {
        answered: refusal === undefined ? answeredNotes[head.via ?? 'person'] : `The person refused the whole visual review. ${refusal}`,
        skipped: 'The person skipped the question: continue without it and do not ask it again.',
        withdrawn: 'The question was withdrawn: its answer is no longer needed, so continue without it.',
        expired: 'No answer before the question expired: continue with what the answer does not block, and say what still needs the person’s decision.',
        open: 'Still waiting for the answer.',
      } satisfies Record<Question['status'], string>
      return {
        ...(head.attachments === undefined ? {} : { attachments: head.attachments }),
        questionId: head.questionId,
        status: head.status,
        selected,
        custom,
        answers,
        note: notes[first.status],
      }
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
      skipped: 'The person skipped the questions: continue without them and do not ask again.',
      expired: 'No answer before the questions expired: continue with what the answer does not block, and say what still needs the person’s decision.',
      withdrawn: 'The questions were withdrawn: their answers are no longer needed, so continue without them.',
    } satisfies Partial<Record<Question['status'], string>>
    const note =
      status === 'skipped' || status === 'expired' || status === 'withdrawn'
        ? settledNotes[status]
        : `The person answered ${answered} of ${questions.length} questions: ${answers.map(said).join('; ')}. Continue with what was answered and do not ask the skipped ones again.`
    return {
      ...(head.attachments === undefined ? {} : { attachments: head.attachments }),
      questionId: head.questionId,
      status,
      selected: head.selected,
      custom: head.custom,
      answers,
      note,
    }
  }

  /** Rests until `due` without a read. In steps of a minute at most: a timer stands still while the computer sleeps. */
  const restUntil = (due: number): Effect.Effect<void> =>
    Effect.flatMap(Clock.currentTimeMillis, now =>
      now >= due ? Effect.void : Effect.andThen(Effect.sleep(Duration.millis(Math.min(due - now, 60_000))), restUntil(due)),
    )

  const wait = (questions: ReadonlyArray<Question>, observeUntil?: number): Effect.Effect<AskOutcome, QuestionStorageFailure, Kernel> =>
    Effect.gen(function* () {
      const ids = questions.map(question => question.id)
      let current = questions
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each wake re-reads the rows the previous one changed
      while (true) {
        const open = current.filter(question => question.status === 'open')
        if (open.length === 0) break
        const now = yield* Clock.currentTimeMillis
        // A later caller observing a detached ask shares its wake, but the sweep still owns the stored deadlines.
        const owned = observeUntil === undefined ? open : []
        yield* Effect.forEach(
          owned.filter(question => now >= deadline(question)),
          question => expire(question, now),
          { discard: true },
        )
        const unanswered = owned.filter(question => now < deadline(question) && question.heldBy !== undefined && now >= question.heldBy.until)
        if (unanswered.length > 0) yield* passUp(unanswered, { by: 'agent-loop', reason: 'the agent holding it did not answer in time' })
        // A call that registered itself before asking (`ask`) keeps its own wake, so a sweep tick can never read it as
        // a question nobody waits on.
        // One that already fired (a part of the form was answered) is replaced: waiting on it again would not wait at all.
        const registered = ids.map(id => pending.get(id)).find(each => each !== undefined)
        const wake = registered === undefined || (yield* Deferred.isDone(registered)) ? yield* Deferred.make<void>() : registered
        for (const id of ids) pending.set(id, wake)
        current = yield* Effect.forEach(current, question => Effect.map(byId(question.id), found => Option.getOrElse(found, () => question)))
        const waiting = current.filter(question => question.status === 'open')
        if (waiting.length === 0) break
        if (observeUntil !== undefined && now >= observeUntil) {
          const outcome = outcomeOf(current.map(question => (question.status === 'open' ? { ...question, status: 'expired' } : question)))

          return { ...outcome, note: 'This wait timed out. Unanswered questions are still open for the person.' }
        }
        const due = observeUntil ?? Math.min(...waiting.map(question => Math.min(deadline(question), question.heldBy?.until ?? Number.POSITIVE_INFINITY)))
        // Already due when this pass began and still open: its row is gone or could not be settled. It rests between tries.
        yield* Effect.raceFirst(Deferred.await(wake), due <= now ? Effect.sleep(lookEvery) : restUntil(due))
      }

      return outcomeOf(current)
    }).pipe(
      Effect.ensuring(
        // Another call may wait on the same questions (a turn that runs again asks them again) with the same wake: told
        // now, it registers its own. Left alone, nothing would wake it any more.
        Effect.forEach(
          questions,
          question => {
            const wake = pending.get(question.id)
            pending.delete(question.id)
            return wake === undefined ? Effect.void : Deferred.succeed(wake, undefined)
          },
          { discard: true },
        ),
      ),
    )

  /** The rows of the waited questions as the last look found them; `null` for one with no row. */
  const looked = new Map<string, string | null>()
  /**
   * One read for every waiting call of this process, however many questions they wait on, and none while no call waits:
   * it wakes the calls whose question another process answered, withdrew or passed on. A question looked at for the
   * first time wakes its call once, so a write between that call's own read and this look is not missed.
   */
  const lookElsewhere = Effect.gen(function* () {
    for (const id of looked.keys()) if (!pending.has(id)) looked.delete(id)
    if (pending.size === 0) return
    const ids = [...pending.keys()]
    const found = yield* sql`SELECT id, question FROM inbox_questions WHERE ${sql.in('id', ids)}`.pipe(
      Effect.flatMap(rows => Schema.decodeUnknownEffect(WaitedRows)(rows)),
      Effect.mapError(storageFailure),
    )
    const stored = new Map(found.map(row => [row.id, row.question]))
    yield* Effect.forEach(
      ids,
      id => {
        const row = stored.get(id) ?? null
        if (looked.get(id) === row) return Effect.void
        looked.set(id, row)
        const wake = pending.get(id)
        return wake === undefined ? Effect.void : Deferred.succeed(wake, undefined)
      },
      { discard: true },
    )
  })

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

  /**
   * How far a question's row answers its thread. A row without it counts as an answer to every message before it, and one
   * sent while the question was open was never read (2026-12-27). It names no run, so nothing takes the row for a step.
   */
  const havingRead = (promptThrough: number): MessagePart => ({ _tag: 'Extension', kind: partKinds.step, data: { promptThrough } })

  /** Posts a relayed part in the parent thread once: a resumed turn re-runs the ask and must not duplicate the row. */
  const postRelay = (questions: ReadonlyArray<Question>, part: MessagePart, anchorKey: string) =>
    Effect.gen(function* () {
      const first = questions[0]
      const thread = first?.relayThreadId
      if (first === undefined || thread === undefined) return
      if ((yield* anchorsOfCall(thread, anchorKey)).length > 0) return
      const kernel = yield* Kernel
      const sent = yield* kernel.invoke(messagesSend, { thread, parts: [havingRead(0), part] })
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
      const parts: ReadonlyArray<MessagePart> = [havingRead(yield* AskedHavingRead), { _tag: 'ToolCall', callId, tool: questionsAsk.id, input }]
      const sent = yield* kernel.invoke(messagesSend, { thread: threadId, parts, once: callId }).pipe(AskedAddress.ownRow(messagesSend.id, threadId))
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
          parts: [havingRead(0), { _tag: 'ToolResult', callId, output: { ...outcomeOf(asked) }, isError: false }],
          once: `${callId}:result`,
        })
        .pipe(AskedAddress.ownRow(messagesSend.id, thread), withInvocation({ ...invocation, participant: asker }))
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
   * agent program that served that thread last: named by nobody, it is refused where no agent was picked. The message is
   * the question's own, for whoever asks: as the asker's, a parent run by the same agent took it for its own words and had
   * nothing to answer. False when no turn could start there.
   */
  const tellParent = (questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const first = questions[0]
      const held = first?.heldBy
      if (first === undefined || held === undefined) return false
      const kernel = yield* Kernel
      const asked = SubagentQuestions.of([first, ...questions.slice(1)])
      const text = SubagentQuestions.text(asked, Math.max(0, Math.round((held.until - (yield* Clock.currentTimeMillis)) / 1_000)))
      const last = yield* LastTurn.of(held.threadId)
      yield* Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const sender: Participant = { id: `question:${invocation.participant.id}`, kind: 'automation', onBehalfOf: invocation.participant }
        yield* kernel
          .invoke(agentRun, {
            ...nextTurnOf(held.threadId, Option.getOrUndefined(last)),
            message: {
              parts: [
                { _tag: 'Extension', kind: SubagentQuestions.partKind, data: asked },
                { _tag: 'Text', text },
              ],
            },
          })
          .pipe(withInvocation({ ...invocation, participant: sender }))
      }).pipe(actingForTurn(questions.map(question => question.runId)))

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

  /** The pictures inside a question's own HTML, named after the question or the choice they stand under. */
  const inlinePictures = (question: Question): ReadonlyArray<AskedPicture> =>
    QuestionPictures.of(question).flatMap(({ name, base64 }) => Option.toArray(askedPicture(name, base64)))

  /** Every picture the questions show, with its size. One that cannot be read is left out: its size is a help, never a reason to refuse. */
  const picturesOf = (questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const stored = questions.flatMap(question =>
        (question.review?.changes ?? []).flatMap(change => [
          ...(change.before === null ? [] : [{ title: `${change.title}, before`, id: change.before }]),
          { title: change.before === null ? change.title : `${change.title}, after`, id: change.after },
        ]),
      )
      const read = yield* Effect.forEach(
        stored,
        ({ title, id }) =>
          kernel.invokeEncoded('artifacts.get', { id, include: 'base64' }).pipe(
            Effect.flatMap(decodePictureBytes),
            Effect.map(({ base64 }) => askedPicture(title, base64)),
            Effect.orElseSucceed(() => Option.none<AskedPicture>()),
          ),
        { concurrency: 4 },
      )

      return [...read.flatMap(Option.toArray), ...questions.flatMap(inlinePictures)]
    })

  /** What a `wait: false` ask answers at once: every question still open, where its answer will arrive, and the size of its pictures. */
  const detachedOutcome = (questions: ReadonlyArray<Question>) =>
    Effect.map(picturesOf(questions), (pictures): AskOutcome => {
      const small = PictureSizes.warning(pictures)
      return {
        ...storedOutcome(questions),
        ...(pictures.length === 0 ? {} : { pictures }),
        ...(small === '' ? {} : { note: `${storedNote} ${small}` }),
      }
    })

  const storedNote = 'Stored for the person: their answer arrives in this thread as a message. Continue with what it does not block.'
  const storedOutcome = (questions: ReadonlyArray<Question>): AskOutcome => ({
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
      ...(question.answer?.attachments === undefined ? {} : { attachments: question.answer.attachments }),
    })),
    note: storedNote,
  })

  const isFileGone = (error: WireError) => error._tag === 'OperationFailed' && JSON.stringify(error.error).includes('"ArtifactNotFound"')
  const reviewHolder = (id: string) => `review:${id}`
  const artifactId = (address: string) => address.replace(/^artifact:/u, '')
  /** The store is asked as the question plugin itself: the person's or agent's own rights say nothing about these holds. */
  const inStore = withInvocation({ participant: { id: 'automation:visual-reviews', kind: 'automation' }, scope: {}, correlationId: 'visual-reviews' })

  /** Lets go of every file a review holds. */
  const releaseHeld = (id: string) =>
    Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('artifacts.release', { holder: reviewHolder(id), confirm: true })).pipe(inStore)

  /** Refuses what is not a stored picture: read with the caller's own rights, so a review shows nothing they could not. */
  const checkPictures = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* Effect.forEach(
        ids,
        id =>
          Effect.gen(function* () {
            const read = yield* kernel.invokeEncoded('artifacts.get', { id }).pipe(
              Effect.mapError(
                error =>
                  new QuestionRefused({
                    message: `the picture ${id} of this visual review could not be read (${error._tag === 'OperationFailed' ? JSON.stringify(error.error) : error.message})`,
                    hint: 'Store it with artifacts.put, then pass the id it returns.',
                  }),
              ),
              Effect.flatMap(found => Effect.mapError(decodePicture(found), storageFailure)),
            )
            if (!read.artifact.mediaType.startsWith('image/'))
              return yield* new QuestionRefused({
                message: `${id} is ${read.artifact.mediaType}, not a picture, so the visual review cannot show it`,
                hint: 'Pass the ids of stored screenshots (PNG, JPEG or WebP).',
              })
          }),
        { concurrency: 4, discard: true },
      )
    })

  /** Holds pictures for a review, all or none, and answers their full ids; refused when one is not stored, since nobody could look at it. */
  const holdPictures = (id: string, asked: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (!(yield* isLoaded(kernel, 'artifacts.hold')))
        return yield* new QuestionRefused({
          message: 'a visual review needs the artifacts plugin, which keeps its pictures',
          hint: 'Enable it with `notre plugins enable artifacts`, or ask a plain question.',
        })
      const ids = [...new Set(asked.map(artifactId))]
      const held = yield* kernel.invokeEncoded('artifacts.hold', { holder: reviewHolder(id), ids }).pipe(
        inStore,
        Effect.mapError(error =>
          isFileGone(error)
            ? new QuestionRefused({
                message: 'a picture of this visual review is not in the store',
                hint: 'Store each with artifacts.put first, then pass the ids it returns.',
              })
            : new QuestionRefused({
                message: `the store could not hold the pictures of this visual review (${error._tag === 'OperationFailed' ? JSON.stringify(error.error) : error.message})`,
                hint: 'Pass the ids artifacts.put returned; if they are right, ask again.',
              }),
        ),
        Effect.flatMap(answer => Effect.mapError(decodeHeld(answer), storageFailure)),
      )
      yield* checkPictures(held.ids)

      return new Map(ids.map((each, index) => [each, held.ids[index] ?? each]))
    })

  /** Holds a new review's pictures in the store before it is asked. A refusal leaves nothing held. */
  const holdReview = (input: { readonly id: string; readonly changes: NonNullable<AskedReview>['changes'] }) =>
    Effect.gen(function* () {
      const held = yield* holdPictures(
        input.id,
        input.changes.flatMap(change => (change.before === undefined ? [change.after] : [change.before, change.after])),
      )
      const full = (address: string) => held.get(artifactId(address)) ?? artifactId(address)

      return {
        changes: input.changes.map((change): ReviewChange => ({
          title: change.title,
          note: change.note ?? '',
          after: full(change.after),
          before: change.before === undefined ? null : full(change.before),
          mark: null,
          replaced: null,
        })),
        pictures: [...new Set(held.values())],
      }
    }).pipe(Effect.onError(() => Effect.ignore(releaseHeld(input.id))))

  /** The pictures a person looked at: the ones each answer of a review they sent themselves was given for. */
  const lookedAt = (question: Question): ReadonlyArray<string> =>
    question.review === undefined || question.status !== 'answered' || question.answer?.via !== undefined
      ? []
      : question.review.changes.flatMap(change =>
          [change.mark, change.replaced?.earlier ?? null].flatMap(mark =>
            mark === null ? [] : mark.before === null ? [mark.after] : [mark.before, mark.after],
          ),
        )

  /**
   * Lets go of a settled review's pictures. One without an answer was not looked at, so another holder keeps it from
   * every clean-up; deleting it by its id works again. The sweep retries a release
   * that failed, so a store that was away never keeps a file for good.
   */
  const releaseReview = (question: Question) =>
    Effect.gen(function* () {
      const { review } = question
      if (review === undefined || question.status === 'open') return
      const kernel = yield* Kernel
      if (!(yield* isLoaded(kernel, 'artifacts.release'))) return
      const looked = new Set(lookedAt(question))
      // One at a time: a file somebody deleted meanwhile must not leave the others without a holder.
      yield* Effect.forEach(
        review.pictures.filter(file => !looked.has(file)),
        file =>
          kernel.invokeEncoded('artifacts.hold', { holder: `unreviewed:${question.id}`, ids: [file] }).pipe(
            inStore,
            Effect.catchIf(isFileGone, () => Effect.void),
          ),
        { discard: true },
      )
      yield* releaseHeld(question.id)
      yield* sql`UPDATE inbox_questions SET question = json_set(question, '$.review.released', json('true')) WHERE id = ${question.id}`
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logWarning(`question ${question.id}: the store still holds the files of this settled visual review; the next sweep retries`, cause),
      ),
    )

  /** Stored visual reviews, without the ones that cannot be read: such a record proves nobody looked, and hides no other. */
  const readableReviews = (query: Effect.Effect<ReadonlyArray<{ readonly question: string }>, { readonly message: string }>) =>
    query.pipe(
      Effect.mapError(storageFailure),
      Effect.flatMap(found =>
        Effect.forEach(found, row =>
          decodeQuestion(row.question).pipe(
            Effect.tapError(cause => Effect.logWarning('questions: a stored visual review cannot be read; its files count as not looked at', cause)),
            Effect.option,
          ),
        ),
      ),
      Effect.map(read => read.flatMap(Option.toArray)),
    )

  /** The earlier set a new one updates: only one asked in the same thread for the same person carries its picks over. */
  const followedSet = (input: { readonly id: string; readonly threadId: string | null; readonly recipient: string }) =>
    Effect.gen(function* () {
      const question = Option.getOrUndefined(yield* byId(yield* resolveId(input.id)))
      if (question?.mockup === undefined || question.threadId !== input.threadId || question.recipient !== input.recipient)
        return yield* new QuestionRefused({
          message: `${input.id} is no mockup set asked in this thread, so nothing can be carried over from it`,
          hint: 'Pass the question id the earlier questions.ask returned here, or leave `follows` out.',
        })

      return { question, mockup: question.mockup }
    })

  const reviewed = (input: typeof questionsReviewed.input.Type) =>
    Effect.gen(function* () {
      const answered = yield* readableReviews(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'answered' AND instr(question, '"review":') > 0`,
      )
      const sent = new Map<string, number>()
      for (const question of answered) for (const file of lookedAt(question)) sent.set(file, Math.max(sent.get(file) ?? 0, question.answer?.at ?? 0))

      return {
        reviewed: input.ids.flatMap(id => {
          const at = sent.get(id)
          return at === undefined ? [] : [{ id, at }]
        }),
      }
    }).pipe(Effect.withSpan('questions reviewed', { attributes: { files: input.ids.length } }))

  const ask = (input: typeof questionsAsk.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const shown = input.questions.find(question => question.review !== undefined)?.review
      if (shown !== undefined && input.questions.length > 1)
        return yield* new QuestionRefused({
          message: 'a visual review is asked on its own: it can stay open for days, and the other questions would wait with it',
          hint: 'Ask it in a questions.ask call of its own.',
        })
      const drawn = input.questions.find(question => question.mockup !== undefined)?.mockup
      if (drawn !== undefined && input.questions.length > 1)
        return yield* new QuestionRefused({
          message: 'a mockup set is asked on its own: it holds its own decisions and can stay open for days',
          hint: 'Ask it in a questions.ask call of its own; another design choice of the same page is one more decision of the set.',
        })
      // A review and a mockup set wait as long as their person needs, so no call waits on them and no timeout ends them.
      const personOnly = shown !== undefined || drawn !== undefined
      const detached = input.wait === false || personOnly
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
        if (detached) return yield* detachedOutcome(known)
        const first = known[0]!
        // A detached ask already reached the person. Do not post another row or acknowledge its delivery.
        if (first.detached === true) {
          const now = yield* Clock.currentTimeMillis

          return yield* wait(known, now + (input.timeoutSeconds ?? defaultTimeout) * 1_000)
        }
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
      const expiresAt = drawn !== undefined || (detached && input.timeoutSeconds === undefined) ? null : now + (input.timeoutSeconds ?? defaultTimeout) * 1_000
      const onRunCard = yield* AskedOnRunCard
      const heldBy =
        parent === null || personOnly ? undefined : { threadId: parent, until: Math.min(now + parentWindow * 1_000, climbEnds({ createdAt: now, expiresAt })) }
      const recipient = humanBehind(invocation.participant)
      const followed = drawn?.follows === undefined ? undefined : yield* followedSet({ id: drawn.follows, threadId, recipient })
      const mockup = drawn === undefined ? undefined : Mockups.stored(drawn, followed?.mockup)
      const review = shown === undefined ? undefined : yield* holdReview({ id: batchId, changes: shown.changes })
      const questions: ReadonlyArray<Question> = input.questions.map((asked, index) => ({
        id: index === 0 ? batchId : WallClock.randomId(),
        askedBy: invocation.participant.id,
        runId: invocation.correlationId,
        recipient,
        threadId,
        ...(relay === null ? {} : { relayThreadId: relay }),
        ...(relay === null || title === null ? {} : { threadTitle: title }),
        ...(heldBy === undefined ? {} : { heldBy }),
        question: asked.question,
        ...(asked.header === undefined ? {} : { header: asked.header }),
        options: review === undefined ? recommendedFirst(asked.options ?? []) : Object.values(VisualReviews.answers).map(label => ({ label })),
        multiSelect: asked.multiSelect ?? false,
        allowCustom: mockup === undefined && (asked.allowCustom ?? true),
        preview: asked.preview ?? null,
        ...(input.questions.length > 1 ? { batch: { id: batchId, index, total: input.questions.length } } : {}),
        status: 'open',
        answer: null,
        links: (asked.links ?? []).map(link => ({ ...link, by: invocation.participant.id, at: now })),
        ...(detached ? { detached: true } : {}),
        ...(review === undefined ? {} : { review }),
        ...(mockup === undefined ? {} : { mockup }),
        ...(onRunCard ? { onRunCard: true } : {}),
        createdAt: now,
        expiresAt,
      }))
      // A call that waits registers before its questions are visible: a sweep tick that found one open in a thread that
      // was archived, or in a thread id that does not exist, would withdraw it, and the ask would answer 'withdrawn'
      // instead of waiting for the person (`withdrawOpen` wakes `pending`). A `wait: false` ask waits for nothing, so the
      // sweep keeps deciding about it.
      const wake = yield* Deferred.make<void>()
      // Taken back however this call ends: one stopped between the store and its wait would keep the sweep off its questions
      // for good, and they would never time out. A wake that is no longer this call's stays. Told as well: another call
      // on the same questions may already wait with this wake, and registers its own.
      const unregister = Effect.suspend(() => {
        for (const { id } of questions) if (pending.get(id) === wake) pending.delete(id)
        return Deferred.succeed(wake, undefined)
      })

      return yield* Effect.gen(function* () {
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
          Effect.onError(() => (review === undefined ? Effect.void : Effect.ignore(releaseHeld(batchId)))),
        )
        yield* announce(questions)
        // The newer set carries the picks over, so the earlier one leaves the person's list.
        if (followed?.question.status === 'open') yield* withdrawOpen(followed.question, 'asked again')
        for (const question of questions) yield* (yield* QuestionStored)(question)
        if (heldBy === undefined) yield* reachPerson(questions)
        else if (!(yield* tellParent(questions))) yield* passUp(questions, { by: 'agent-loop', reason: 'the agent above could not be reached' })
        if (detached) return yield* detachedOutcome(questions)
        if (relay === null && askedAt === null && threadId !== null) yield* postAskRow(questions, threadId)

        return yield* waitAndClose(questions)
      }).pipe(Effect.ensuring(unregister))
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
          ...answers.flatMap(answer => answer.attachments ?? []),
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
        actingForTurn(questions.map(question => question.runId)),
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
        caller: 'agent-loop/stale-question',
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
    question.review === undefined &&
    question.mockup === undefined &&
    question.relayThreadId === undefined &&
    question.heldBy === undefined &&
    question.escalation === undefined &&
    question.waitsForPerson !== true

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
      if (now >= deadline(first)) {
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
    // whole-table-read: it holds one row once the one-time pass has run, none before.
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
   * The sweep owns detached questions even when another call observes them, and waiting questions whose call is gone. One whose
   * asking thread was archived or is gone is withdrawn, since nobody reads its answer there, and so is one the judge
   * reads as moot (`staleAdvice`). At a deadline the asking thread gets the recommended option. Without one the
   * question expires unanswered. A hold whose window passed goes one level up. A waiting call keeps its own timers.
   */
  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* tellAgain(now)
    const open = (yield* rows(
      // whole-table-read: the index of open questions holds only those, and the sweep needs each one.
      sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC`,
    )).filter(question => question.detached === true || !pending.has(question.id))
    const presence = new Map(
      yield* Effect.forEach(new Set(open.flatMap(question => (question.threadId === null ? [] : [question.threadId]))), thread =>
        Effect.map(threadPresence(thread), state => [thread, state] as const),
      ),
    )
    // A visual review outlives its thread: the person has still not looked, and its pictures are what they would look at.
    const abandoned = open.filter(
      question => question.review === undefined && question.threadId !== null && ['archived', 'missing'].includes(presence.get(question.threadId) ?? 'unknown'),
    )
    yield* Effect.forEach(
      abandoned,
      question => withdrawOpen(question, presence.get(question.threadId ?? '') === 'archived' ? 'the asking thread was archived' : 'the asking thread is gone'),
      { discard: true },
    )
    const moot = yield* Effect.forEach(
      open.filter(question => question.review === undefined && question.mockup === undefined && !abandoned.includes(question) && now < deadline(question)),
      question => Effect.map(mootReason(question, now), reason => Option.map(reason, why => ({ question, why }))),
    )
    yield* Effect.forEach(
      moot.flatMap(found => Option.toArray(found)),
      found => withdrawOne(found.question, `the thread moved on: ${found.why}`),
      { discard: true },
    )
    const settledMoot = new Set(moot.flatMap(found => Option.toArray(Option.map(found, each => each.question.id))))
    const live = open.filter(question => !abandoned.includes(question) && !settledMoot.has(question.id))
    const timedOut = live.filter(question => question.waitsForPerson !== true && now >= deadline(question))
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
    const unreleased = yield* readableReviews(
      sql<{ readonly question: string }>`SELECT question FROM inbox_questions
          WHERE status IN ('answered', 'skipped', 'withdrawn', 'expired') AND instr(question, '"review":') > 0 AND instr(question, '"released":true') = 0`,
    )
    yield* Effect.forEach(unreleased, releaseReview, { discard: true })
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

  yield* Effect.forkIn(
    lookElsewhere.pipe(
      Effect.catchCause(cause =>
        Effect.logWarning('questions: answers given in another process were not looked for; the next look retries', { cause: String(cause) }),
      ),
      repeatWhileCurrent(handle, lookEvery),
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
      yield* releaseReview(withdrawn)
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
                // The same words about another page are another review.
                each.review === undefined &&
                each.mockup === undefined &&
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

  /** The person calling, refused for anyone who is not one. */
  const personCalling = Effect.flatMap(CurrentInvocation, ({ participant }) =>
    Participants.actsAsPerson(participant)
      ? Effect.succeed(participant)
      : Effect.fail(
          new QuestionRefused({
            message: 'answering a question is a person’s decision: an agent, a service, a paired device or another installation does not answer for them',
            hint: 'Answer it in the thread, or `notre questions answer` on the installation.',
          }),
        ),
  )

  /**
   * The person looking at a review. A call made inside a run is refused as well: nobody looked at the pictures there.
   */
  const reviewerCalling = Effect.gen(function* () {
    if ((yield* CurrentRunScope) !== undefined)
      return yield* new QuestionRefused({
        message: 'a visual review is a person’s decision: a plan step or another run does not answer or send it, whoever started it',
        hint: 'Open the visual review in its thread and answer it there.',
      })

    return yield* personCalling
  })

  /** Refuses an answer the asking turn would read from someone whose words may not join it: the question stays open. */
  const answerJoins = (question: Question, writer: Participant) =>
    Effect.gen(function* () {
      if (question.threadId === null || (yield* askingTurn(question)).state !== 'live') return
      const closed = yield* turnClosedTo({ threadId: question.threadId, writer, runId: question.runId }).pipe(Effect.mapError(storageFailure))
      if (Option.isNone(closed)) return
      return yield* new QuestionRefused({
        message: 'The turn that asks was started by someone who may do more, so your message starts its own turn and does not answer this question.',
        hint: 'Write it as a message: it waits in line and starts the next turn. The question stays open for the person the turn runs for.',
      })
    })

  /** Refuses a file that is not in the artifact store: an answer names only what its agent can open. */
  const uploaded = (files: ReadonlyArray<AnswerFile>) =>
    files.every(file => /^artifact:sha256:[a-f0-9]{64}$/u.test(file.uri))
      ? Effect.void
      : Effect.fail(new QuestionRefused({ message: 'This file has no uploaded artifact.', hint: 'Attach the file again.' }))

  /** Stores one answer; `tell`: no call returns it, so the asking thread still has to be told. `sentReview`: the answer is what a sent review's own marks say. */
  const recordAnswer = (input: typeof questionsAnswer.input.Type, send: Send, sentReview = false) =>
    Effect.gen(function* () {
      const participant = yield* personCalling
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
        if (
          JSON.stringify(stored.attachments ?? []) === JSON.stringify(input.attachments ?? []) &&
          sameSelected &&
          stored.custom === askedCustom &&
          (stored.fromMessageId ?? undefined) === input.fromMessageId
        )
          return { question, tell: false }
      }
      const late = (question.status === 'expired' || (question.status === 'open' && question.detached === true)) && settings.lateAnswers !== false
      if (question.status !== 'open' && !late)
        return yield* new QuestionRefused({
          message: `question ${question.id} is already ${question.status}`,
          hint: 'Nothing to answer; ask the agent again in the thread.',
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
      const picked = input.selected ?? (proposal === undefined || input.custom !== undefined ? [] : proposal.selected)
      const custom =
        input.custom === undefined || input.custom === ''
          ? input.selected === undefined && input.custom === undefined && proposal !== undefined
            ? proposal.custom
            : null
          : input.custom
      if (question.mockup !== undefined && !sentReview)
        return yield* new QuestionRefused({
          message: 'a mockup set is answered decision by decision, on its drawn page',
          hint: 'Open it in the Questions panel, choose there, then send it.',
        })
      if (!sentReview) yield* checkChoice(question, picked, custom)
      // "Later" is not an answer: the review stays open and its pictures stay safe.
      if (question.review !== undefined && picked.includes(VisualReviews.answers.later)) return { question, tell: false }
      if (question.review !== undefined && !sentReview)
        return yield* new QuestionRefused({
          message: 'a visual review is answered change by change, so each answer names the pictures it is about',
          hint: 'Open it in the Questions panel, answer each change, then send it.',
        })
      if (!late) yield* answerJoins(question, participant)
      const attachments = input.attachments ?? []
      yield* uploaded(attachments)
      if (attachments.length > 0 && !question.allowCustom && picked.length === 0)
        return yield* new QuestionRefused({ message: 'This question requires a choice.', hint: 'Choose an option to send with the files.' })
      const recorded = {
        selected: picked,
        custom,
        ...(attachments.length ? { attachments } : {}),
        by: participant.id,
        at: yield* Clock.currentTimeMillis,
      }
      const answered: Question = {
        ...question,
        status: picked.length === 0 && custom === null && attachments.length === 0 ? 'skipped' : 'answered',
        answer: input.fromMessageId === undefined ? recorded : { ...recorded, fromMessageId: input.fromMessageId },
      }
      if (!(yield* settle(answered, question.status === 'expired' ? 'expired' : 'open', input.fromMessageId, send)))
        return yield* new QuestionRefused({
          message: `question ${question.id} was answered or expired meanwhile`,
          hint: 'Read it with `notre questions get`.',
        })
      yield* releaseReview(answered)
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

  /** One write to a review at a time: an answer read, compared and stored is never crossed by another window's or by the send. */
  const reviewing = yield* Semaphore.make(1)

  const openReview = (id: string) =>
    Effect.gen(function* () {
      const found = yield* byId(yield* resolveId(id))
      if (Option.isNone(found)) return yield* notFound(id)
      const question = found.value
      yield* readable(question)
      if (question.review === undefined)
        return yield* new QuestionRefused({ message: `question ${question.id} is not a visual review`, hint: 'Answer it with its choices.' })
      if (question.status !== 'open')
        return yield* new QuestionRefused({ message: `this visual review is already ${question.status}`, hint: 'Nothing more to answer here.' })

      return { question, review: question.review }
    })

  const changeAt = (changes: ReadonlyArray<ReviewChange>, index: number) => {
    const change = changes[index]

    return change === undefined
      ? Effect.fail(new QuestionRefused({ message: `this visual review has ${changes.length} changes`, hint: 'Count them from 0.' }))
      : Effect.succeed(change)
  }

  /** Stores an open review's changes: the one writer of `$.review` besides its release. */
  const saveReview = (question: Question, review: NonNullable<Question['review']>) =>
    Effect.gen(function* () {
      const saved = yield* Effect.mapError(
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = json_set(question, '$.review', json(${JSON.stringify(review)}))
            WHERE id = ${question.id} AND status = 'open' RETURNING id`,
        storageFailure,
      )
      if (saved.length === 0)
        return yield* new QuestionRefused({ message: 'this visual review is no longer open', hint: 'Read it with `notre questions get`.' })
      const next: Question = { ...question, review }
      yield* announce([next])

      return next
    })

  const mark = (input: typeof questionsMark.input.Type) =>
    reviewing
      .withPermits(1)(
        Effect.gen(function* () {
          const participant = yield* reviewerCalling
          const { question, review } = yield* openReview(input.id)
          const change = yield* changeAt(review.changes, input.change)
          if (change.after !== input.after || change.before !== input.before)
            return yield* new QuestionRefused({
              message: 'the picture was replaced while you looked at the earlier one, so this answer was not saved',
              hint: 'Look at the new picture, then answer it.',
            })
          const words = input.verdict === 'change' ? input.words.trim() : ''
          // The same answer again (a retry, or both windows agree) is saved already.
          if (change.mark?.verdict === input.verdict && change.mark.words === words) return question
          if ((change.mark?.at ?? null) !== input.seen)
            return yield* new QuestionRefused({
              message: 'another window saved a different answer for this change, so yours was not saved over it',
              hint: 'It shows the saved answer now; answer again to change it.',
            })
          const now = yield* Clock.currentTimeMillis
          const at = Math.max(now, (change.mark?.at ?? 0) + 1)
          const marked = { verdict: input.verdict, words, after: change.after, before: change.before, by: participant.id, at }

          return yield* saveReview(question, { ...review, changes: review.changes.with(input.change, { ...change, mark: marked }) })
        }),
      )
      .pipe(Effect.withSpan('visual review mark', { attributes: { change: input.change } }))

  const sendReview = (input: typeof questionsSendReview.input.Type) =>
    reviewing
      .withPermits(1)(
        Effect.gen(function* () {
          yield* reviewerCalling
          const { question, review } = yield* openReview(input.id)
          const comment = (input.comment ?? '').trim()
          const refused = input.refuse === true
          if (refused && comment === '')
            return yield* new QuestionRefused({
              message: 'a visual review is refused with words, so the agent learns why',
              hint: 'Write why in the comment, then refuse it.',
            })
          const missing = review.changes.filter(change => change.mark === null).length
          if (!refused && missing > 0)
            return yield* new QuestionRefused({
              message: `${missing} of ${review.changes.length} changes have no answer yet`,
              hint: 'Answer each with "Good" or "Change this", then send the visual review.',
            })
          if (!refused && (review.changes.length !== input.seen.length || review.changes.some((change, index) => change.mark?.at !== input.seen[index])))
            return yield* new QuestionRefused({
              message: 'another window changed an answer meanwhile, so nothing was sent',
              hint: 'It shows the saved answers now; look at them, then send again.',
            })
          // Kept with the review before the answer is: a send that failed half way is written again by the next one.
          if (comment !== (review.comment ?? '') || refused !== (review.refused ?? false)) {
            const { comment: _, refused: __, ...rest } = review
            yield* saveReview(question, { ...rest, ...(comment === '' ? {} : { comment }), ...(refused ? { refused } : {}) })
          }
          const said = refused ? VisualReviews.refusal(review.changes, comment) : VisualReviews.summary(review.changes, comment)
          const send = yield* newSend
          const recorded = yield* recordAnswer(
            { id: question.id, selected: [said.selected], ...(said.custom === null ? {} : { custom: said.custom }) },
            send,
            true,
          )

          return { ...recorded, send }
        }),
      )
      .pipe(
        Effect.tap(({ question, tell, send }) => (tell ? deliver(send.id, [question]) : Effect.void)),
        Effect.map(({ question }) => question),
        Effect.withSpan('visual review send', { attributes: { changes: input.seen.length, refused: input.refuse === true } }),
      )

  const replacePicture = (input: typeof questionsReplacePicture.input.Type) =>
    reviewing
      .withPermits(1)(
        Effect.gen(function* () {
          const { question, review } = yield* openReview(input.id)
          const { participant, scope } = yield* CurrentInvocation
          // Every thread of one agent program calls under the same name, so the thread and its person tell its askers apart.
          const sameThread = participant.kind === 'human' || (scope.thread ?? null) === question.threadId
          if (participant.id !== question.askedBy || humanBehind(participant) !== question.recipient || !sameThread)
            return yield* new QuestionRefused({
              message: 'only the agent that asked this visual review replaces its pictures',
              hint: 'Replace them from the thread that asked, or ask a visual review of your own with `questions.ask`.',
            })
          const change = yield* changeAt(review.changes, input.change)
          const held = yield* holdPictures(question.id, input.before === undefined ? [input.after] : [input.before, input.after])
          const full = (address: string) => held.get(artifactId(address)) ?? artifactId(address)
          const after = full(input.after)
          const before = input.before === undefined ? change.before : full(input.before)
          if (after === change.after && before === change.before) return question
          const at = yield* Clock.currentTimeMillis

          return yield* saveReview(question, {
            ...review,
            pictures: [...new Set([...review.pictures, ...held.values()])],
            changes: review.changes.with(input.change, {
              ...change,
              after,
              before,
              mark: null,
              // The person's last answer stays readable, also when the pictures are replaced twice.
              replaced: { why: input.why, at, earlier: change.mark ?? change.replaced?.earlier ?? null },
            }),
          })
        }),
      )
      .pipe(Effect.withSpan('visual review replace picture', { attributes: { change: input.change } }))

  const openMockup = (id: string) =>
    Effect.gen(function* () {
      const found = yield* byId(yield* resolveId(id))
      if (Option.isNone(found)) return yield* notFound(id)
      const question = found.value
      yield* readable(question)
      if (question.mockup === undefined)
        return yield* new QuestionRefused({ message: `question ${question.id} is not a mockup set`, hint: 'Answer it with its choices.' })
      if (question.status !== 'open')
        return yield* new QuestionRefused({ message: `this mockup set is already ${question.status}`, hint: 'Nothing more to answer here.' })

      return { question, mockup: question.mockup }
    })

  /** Stores an open set's answers: the one writer of `$.mockup`. */
  const saveMockup = (question: Question, mockup: Mockup) =>
    Effect.gen(function* () {
      const saved = yield* Effect.mapError(
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = json_set(question, '$.mockup', json(${JSON.stringify(mockup)}))
            WHERE id = ${question.id} AND status = 'open' RETURNING id`,
        storageFailure,
      )
      if (saved.length === 0) return yield* new QuestionRefused({ message: 'this mockup set is no longer open', hint: 'Read it with `notre questions get`.' })
      const next: Question = { ...question, mockup }
      yield* announce([next])

      return next
    })

  const markMockup = (input: typeof questionsMarkMockup.input.Type) =>
    reviewing
      .withPermits(1)(
        Effect.gen(function* () {
          const participant = yield* reviewerCalling
          const { question, mockup } = yield* openMockup(input.id)
          const index = mockup.decisions.findIndex(decision => decision.id === input.decision)
          const decision = mockup.decisions[index]
          if (decision === undefined)
            return yield* new QuestionRefused({
              message: `this mockup set has no decision ${input.decision}`,
              hint: `Its decisions are ${mockup.decisions.map(each => each.id).join(', ')}.`,
            })
          const problem = Mockups.answerProblem(decision, input.answer)
          if (problem !== undefined)
            return yield* new QuestionRefused({ message: problem, hint: `Its options are ${decision.options.map(option => option.id).join(', ')}.` })
          // The same answer again (a retry, or both windows agree) is saved already.
          if (Mockups.sameAnswer(decision.mark, input.answer)) return question
          yield* uploaded(input.answer.attachments)
          if ((decision.mark?.at ?? null) !== input.seen)
            return yield* new QuestionRefused({
              message: 'another window saved a different answer for this decision, so yours was not saved over it',
              hint: 'It shows the saved answer now; answer again to change it.',
            })
          const at = Math.max(yield* Clock.currentTimeMillis, (decision.mark?.at ?? 0) + 1)
          const mark = { ...input.answer, note: input.answer.note.trim(), by: participant.id, at }

          return yield* saveMockup(question, { ...mockup, decisions: mockup.decisions.with(index, { ...decision, mark }) })
        }),
      )
      .pipe(Effect.withSpan('mockup mark'))

  const sendMockup = (input: typeof questionsSendMockup.input.Type) =>
    reviewing
      .withPermits(1)(
        Effect.gen(function* () {
          yield* reviewerCalling
          const { question, mockup } = yield* openMockup(input.id)
          const comment = (input.comment ?? '').trim()
          const attachments = input.attachments ?? []
          yield* uploaded(attachments)
          if (comment === '' && attachments.length === 0 && mockup.decisions.every(decision => Mockups.sameAnswer(decision.mark, null)))
            return yield* new QuestionRefused({
              message: 'nothing is answered in this mockup set yet',
              hint: 'Choose an option, ask for a change, write a comment or attach a file, then send it.',
            })
          if (mockup.decisions.length !== input.seen.length || mockup.decisions.some((decision, index) => (decision.mark?.at ?? null) !== input.seen[index]))
            return yield* new QuestionRefused({
              message: 'another window changed an answer meanwhile, so nothing was sent',
              hint: 'It shows the saved answers now; look at them, then send again.',
            })
          const said = Mockups.summary(mockup.decisions, comment, attachments)
          if (said.files.length > maxAnswerFiles)
            return yield* new QuestionRefused({
              message: `this mockup set has ${said.files.length} files, and one answer takes ${maxAnswerFiles}`,
              hint: 'Remove some files, then send it.',
            })
          // Kept with the set before the answer is: a send that failed half way is written again by the next one.
          const { comment: _, attachments: __, ...rest } = mockup
          const kept: Mockup = { ...rest, ...(comment === '' ? {} : { comment }), ...(attachments.length === 0 ? {} : { attachments }) }
          if (JSON.stringify([kept.comment, kept.attachments]) !== JSON.stringify([mockup.comment, mockup.attachments])) yield* saveMockup(question, kept)
          const send = yield* newSend
          const recorded = yield* recordAnswer(
            { id: question.id, selected: [said.selected], custom: said.custom, ...(said.files.length === 0 ? {} : { attachments: said.files }) },
            send,
            true,
          )

          return { ...recorded, send }
        }),
      )
      .pipe(
        Effect.tap(({ question, tell, send }) => (tell ? deliver(send.id, [question]) : Effect.void)),
        Effect.map(({ question }) => question),
        Effect.withSpan('mockup send', { attributes: { decisions: input.seen.length } }),
      )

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
      const send = yield* newSend
      if (!(yield* settle(answered, 'held', undefined, send)))
        return yield* new QuestionRefused({
          message: `question ${question.id} was answered or passed up to the person meanwhile`,
          hint: 'Read it with `notre questions get`.',
        })
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)

      // A waiting call clears the delivery mark when it reads the answer. Otherwise the thread needs a message.
      const turn = yield* askingTurn(answered)
      if (answered.detached === true || turn.state === 'stopped' || turn.state === 'ended') yield* deliver(send.id, [answered])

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
      const personWaits = Participants.actsAsPerson(invocation.participant) && humanBehind(invocation.participant) === question.recipient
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
      const person = Participants.actsAsPerson(invocation.participant)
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
   * The threads of the given rows the reader may not read, asked by `threads.readable` the way `readable-threads` asks it;
   * none without the threads plugin. A decision that fails ends the read (`orDie`): it never shows the rows whole.
   */
  const unreadableThreads = (where: string, params: ReadonlyArray<string | number>) =>
    Effect.gen(function* () {
      const found = yield* sql
        .unsafe<{ readonly threadId: string }>(`SELECT DISTINCT thread_id AS threadId FROM inbox_questions WHERE ${where} AND thread_id IS NOT NULL`, params)
        .pipe(Effect.mapError(storageFailure))

      return [...(yield* unreadableThreadsOf(found.map(row => row.threadId)))]
    })

  /** The threads of the given rows that belong to `project`; none without the threads plugin. */
  const projectThreads = (where: string, params: ReadonlyArray<string | number>, project: string) =>
    Effect.gen(function* () {
      const found = yield* sql
        .unsafe<{ readonly threadId: string }>(`SELECT DISTINCT thread_id AS threadId FROM inbox_questions WHERE ${where} AND thread_id IS NOT NULL`, params)
        .pipe(Effect.mapError(storageFailure))

      return yield* threadsInProject(
        found.map(row => row.threadId),
        project,
      )
    })

  /**
   * The one list (`plugins/agent-loop/README.md` op 7): this plugin's questions only, because the
   * workstream plugin appends its ask rows through `contribute(questions.board)` — its own ledger, one place to read,
   * and the list is the questions alone when that plugin is off.
   */
  const board = (input: typeof questionsBoard.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = humanBehind(invocation.participant)
      const now = yield* Clock.currentTimeMillis
      const threadId = input.threadId ?? null
      const direction = input.direction ?? 'all'
      const group = input.group ?? null
      const limit = input.limit ?? QuestionBoardRows.boardLimit(group)
      const cursor = input.after === undefined ? undefined : Option.getOrUndefined(QuestionBoardRows.readCursor(input.after))
      if (input.after !== undefined && cursor === undefined)
        return yield* new QuestionRefused({
          message: 'the page cursor is not one this list gave',
          hint: 'Read the list from its start: leave out `after`.',
        })
      const places = threadId === null ? new Map<string, { readonly messageId: string; readonly callId: string }>() : yield* anchorsOfThread(threadId)

      // The thread (or the recipient) the rows of this read belong to: `opened` honours it too, not only the tabs.
      const threadScope: Array<string> = threadId === null ? ['recipient = ?'] : ['(thread_id = ? OR relay_thread_id = ?)']
      const threadParams: Array<string | number> = threadId === null ? [recipient] : [threadId, threadId]
      // A thread the reader may not read is left out of the counts, the pages and `opened`, before any of them is read:
      // the `readable-threads` finalize keeps the same rule for the rows other plugins add.
      const unreadable = yield* unreadableThreads(threadScope.join(' AND '), threadParams)
      const hidden = unreadable.length === 0 ? [] : [`(thread_id IS NULL OR thread_id NOT IN (${unreadable.map(() => '?').join(', ')}))`]
      // One project's rows, across threads: those asked in its threads (`threads.titles` says whose a thread is).
      const project = threadId === null && input.project !== undefined && input.project !== '' ? input.project : null
      const inProject = project === null ? [] : [...(yield* projectThreads(threadScope.join(' AND '), threadParams, project))]
      const projectScope = project === null ? [] : [inProject.length === 0 ? '0' : `thread_id IN (${inProject.map(() => '?').join(', ')})`]

      // The rows the thread, the recipient and the direction match: the pages, the tab counts and "answered since" share it.
      const scope: Array<string> = [...threadScope, ...hidden, ...projectScope]
      const params: Array<string | number> = [...threadParams, ...unreadable, ...inProject]
      // Questions are all asked to the person: `me-asked` is the asks' side, so it matches none here.
      if (direction === 'me-asked') scope.push('0')
      if (direction === 'reviews') scope.push("json_type(question, '$.review') IS NOT NULL")
      const scoped = scope.join(' AND ')
      // The search words all have to be in the fields `rowHaystack` searches: id, question, answer picks and own words, links.
      const words = QuestionBoardRows.searchWords(input.search ?? '')
      const haystack = `lower(id || ' ' || coalesce(json_extract(question, '$.question'), '') || ' ' || coalesce((SELECT group_concat(value, ' ') FROM json_each(question, '$.answer.selected')), '') || ' ' || coalesce(json_extract(question, '$.answer.custom'), '') || ' ' || coalesce((SELECT group_concat(json_extract(value, '$.kind') || ' ' || json_extract(value, '$.value') || ' ' || coalesce(json_extract(value, '$.label'), ''), ' ') FROM json_each(question, '$.links')), ''))`
      // Each word matches either spelling: SQLite's `lower()` leaves a non-ASCII letter's case as it was written.
      const searchClauses = words.map(
        word =>
          `(${QuestionBoardRows.searchSpellings(word)
            .map(() => `instr(${haystack}, ?) > 0`)
            .join(' OR ')})`,
      )
      const where = [scoped, ...searchClauses].join(' AND ')
      const whereParams = [...params, ...words.flatMap(word => QuestionBoardRows.searchSpellings(word))]
      // The same values `questionRowOf` and `keyOf` compute, so the page, the groups and the cursor agree. `needsPerson`
      // is `status = 'open'` there, the rank's own condition; the order's last key is the row id `q:<id>`, as `compareKeys` sorts it.
      const historyList = historyStatuses.map(status => `'${status}'`).join(', ')
      const groupSql = `CASE WHEN status = 'open' THEN 'open' WHEN status IN (${historyList}) THEN 'history' ELSE 'answered' END`
      const groupWhere = {
        open: "status = 'open'",
        history: `status IN (${historyList})`,
        answered: `status NOT IN ('open', ${historyList})`,
      }
      const rankSql = `CASE WHEN status = 'open' THEN 0 ELSE 1 END`
      const updatedSql = `MAX(json_extract(question, '$.createdAt'), COALESCE(json_extract(question, '$.answer.at'), 0), COALESCE(json_extract(question, '$.proposal.at'), 0))`

      const counted = yield* sql
        .unsafe<{ readonly grp: string; readonly n: number }>(
          `SELECT ${groupSql} AS grp, COUNT(*) AS n FROM inbox_questions WHERE ${where} GROUP BY grp`,
          whereParams,
        )
        .pipe(Effect.mapError(storageFailure))
      const countOf = (name: string) => counted.find(each => each.grp === name)?.n ?? 0
      const groups = { open: countOf('open'), answered: countOf('answered'), history: countOf('history'), needs: countOf('open') }

      const pageClauses = [where]
      const pageParams: Array<string | number> = [...whereParams]
      // The group as plain `status` conditions, the same rows `groupSql` names, so an index can serve the page.
      if (group !== null) pageClauses.push(groupWhere[group])
      if (cursor !== undefined) {
        pageClauses.push(`(${rankSql} > ? OR (${rankSql} = ? AND (${updatedSql} < ? OR (${updatedSql} = ? AND ('q:' || id) < ?))))`)
        pageParams.push(cursor.rank, cursor.rank, cursor.at, cursor.at, cursor.id)
      }
      pageParams.push(limit + 1)
      const found = yield* rows(
        sql.unsafe<{ readonly question: string }>(
          `SELECT question FROM inbox_questions WHERE ${pageClauses.join(' AND ')} ORDER BY ${rankSql} ASC, ${updatedSql} DESC, 'q:' || id DESC LIMIT ?`,
          pageParams,
        ),
      )
      // One more row than the page holds says there is a next page; `pageOf` cuts it with the same order the workstream's asks merge in.
      const page = QuestionBoardRows.pageOf(
        found.map(question => ({ ...questionRowOf(question), anchor: places.get(question.id) ?? null })),
        limit,
        false,
      )
      const pageRows = page.rows
      const next = page.next

      const othersAnswered =
        group === 'open' && cursor === undefined
          ? yield* sql
              .unsafe<{ readonly threadId: string | null; readonly at: number }>(
                `SELECT thread_id AS threadId, json_extract(question, '$.answer.at') AS at FROM inbox_questions
                  WHERE ${scoped} AND status = 'answered' AND COALESCE(json_extract(question, '$.answer.by'), '') <> ?
                  ORDER BY at DESC LIMIT 100`,
                [...params, recipient],
              )
              .pipe(Effect.mapError(storageFailure))
          : []

      // `opened` is the one row asked for, whatever its group or page, in the thread asked for and only where the reader may read it.
      const opened =
        input.row === undefined || !input.row.startsWith('q:')
          ? null
          : yield* rows(
              sql.unsafe<{ readonly question: string }>(`SELECT question FROM inbox_questions WHERE id = ? AND ${[...threadScope, ...hidden].join(' AND ')}`, [
                input.row.slice(2),
                ...threadParams,
                ...unreadable,
              ]),
            ).pipe(
              Effect.map(found =>
                found[0] === undefined
                  ? null
                  : QuestionBoardRows.boardRowOf({ ...questionRowOf(found[0]), anchor: places.get(found[0].id) ?? null }, { now, viewer: recipient }),
              ),
            )

      const listed = questionBoardOf(pageRows, { now, viewer: recipient })

      return {
        ...listed,
        card: group === null ? listed.card : [],
        listed: group === null ? listed.listed : [],
        unanswered: group === null ? listed.unanswered : [],
        answered: group === null ? listed.answered : [],
        groups,
        next,
        opened,
        othersAnswered,
      }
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

  /**
   * A write made by another process (`notre questions answer` runs in its own) never reaches `changes`, so the open set is
   * read again every `lookEvery` and a changed one refreshes the watcher: an empty `questionId`, the scope's own thread or
   * recipient, which the watcher's filter keeps. Without it the To answer band and the status count stay at the old number.
   */
  const refreshWhenOpenChanges = (
    openSet: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly status: string }>, { readonly message: string }>,
    scope: { readonly threadId?: string; readonly recipient?: string },
  ) => {
    const key = Effect.map(openSet, found => found.map(row => `${row.id}:${row.status}`).join('|')).pipe(Effect.mapError(storageFailure))
    const refresh = { questionId: '', threads: scope.threadId === undefined ? [] : [scope.threadId], recipient: scope.recipient ?? '' }
    return Stream.concat(Stream.fromEffect(key), Stream.tick(lookEvery).pipe(Stream.mapEffect(() => key))).pipe(
      Stream.changes,
      Stream.drop(1),
      Stream.map(() => refresh),
    )
  }

  /** One thread's question writes, for a reader of that thread, or every question waiting on the caller without a thread. */
  const watch = (input: typeof questionsWatch.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const threadId = input.threadId
        if (threadId === undefined) {
          const invocation = yield* CurrentInvocation
          const recipient = humanBehind(invocation.participant)
          const mine = sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open' AND recipient = ${recipient}`
          const openSet = sql<{ readonly id: string; readonly status: string }>`SELECT id, status FROM inbox_questions
              WHERE status = 'open' AND recipient = ${recipient} ORDER BY id`

          return (yield* openThenWrites(rows(mine))).pipe(
            Stream.filter(change => change.recipient === recipient),
            Stream.merge(refreshWhenOpenChanges(openSet, { recipient })),
          )
        }
        yield* readableThread(threadId, `the questions of thread ${threadId}`)
        const shown = sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open'
            AND (thread_id = ${threadId} OR relay_thread_id = ${threadId})`
        const openSet = sql<{ readonly id: string; readonly status: string }>`SELECT id, status FROM inbox_questions
            WHERE status = 'open' AND (thread_id = ${threadId} OR relay_thread_id = ${threadId}) ORDER BY id`

        return (yield* openThenWrites(rows(shown))).pipe(
          Stream.filter(change => change.threads.includes(threadId)),
          Stream.merge(refreshWhenOpenChanges(openSet, { threadId })),
        )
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
    whenLoaded(answerTitles),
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
    questionsWaitingImpl({ sql, recipientOf: humanBehind }),
    contribute(questionsBoard).impl({ name: 'sqlite', strength: 'default', run: board }),
    whenLoaded(
      contribute(questionsBoard).finalize({
        name: 'readable-threads',
        // After every plugin that adds rows of its own.
        band: 'policy',
        map: (output, input) =>
          Effect.gen(function* () {
            const threads = [
              ...new Set([
                ...output.rows.flatMap(row => (row.threadId === null ? [] : [row.threadId])),
                ...(output.opened === null || output.opened.threadId === null ? [] : [output.opened.threadId]),
                ...output.othersAnswered.flatMap(row => (row.threadId === null ? [] : [row.threadId])),
              ]),
            ]
            const unreadable = yield* unreadableThreadsOf(threads)
            if (unreadable.size === 0) return output

            const visible = (threadId: string | null) => threadId === null || !unreadable.has(threadId)
            const opened = output.opened !== null && !visible(output.opened.threadId) ? null : output.opened
            // A tab's read carries no lists: they stay empty, as `questions.board` answers them.
            const now = yield* Clock.currentTimeMillis
            const listed = questionBoardOf(
              output.rows.filter(row => visible(row.threadId)),
              { now, viewer: output.viewer },
            )

            return {
              ...listed,
              card: input.group === undefined ? listed.card : [],
              listed: input.group === undefined ? listed.listed : [],
              unanswered: input.group === undefined ? listed.unanswered : [],
              answered: input.group === undefined ? listed.answered : [],
              groups: output.groups,
              next: output.next,
              opened,
              othersAnswered: output.othersAnswered.filter(row => visible(row.threadId)),
            }
            // Threads that cannot be decided end the call rather than leave the rows whole.
          }).pipe(Effect.orDie),
      }),
    ),
    contribute(questionsReviewed).impl({ name: 'sqlite', strength: 'default', run: reviewed }),
    contribute(questionsMark).impl({ name: 'sqlite', strength: 'default', run: mark }),
    contribute(questionsSendReview).impl({ name: 'sqlite', strength: 'default', run: sendReview }),
    contribute(questionsReplacePicture).impl({ name: 'sqlite', strength: 'default', run: replacePicture }),
    contribute(questionsMarkMockup).impl({ name: 'sqlite', strength: 'default', run: markMockup }),
    contribute(questionsSendMockup).impl({ name: 'sqlite', strength: 'default', run: sendMockup }),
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
        reviewsPanel,
        questionsCard,
        askToolView,
        askUserQuestionView,
        questionTimelineCard,
        askUserQuestionTimelineCard,
        questionDockItem,
        questionStatusItem,
        questionWaitingItem,
        questionBand,
        reviewBand,
        waitingBand,
        answersRecordItem,
        subagentQuestionItem,
      ],
    }),
    whenLoaded(exposures),
  ]
})
