import { Codecs } from '@notrecode/kernel/codecs'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Effect, Option, Result, Schema, Stream } from 'effect'
import type { Question, QuestionBoard, QuestionRow } from '../question-contracts.ts'
import { questionsBatch, questionsBoard, questionsPending } from '../question-contracts.ts'

type TransportClient = KernelClient['Service']
type OptimisticPatch = Parameters<NonNullable<TransportClient['optimistic']>>[0]['patches'][number]

/**
 * A pressed answer shown at once in every view that reads the question (the Questions panel, the thread's question card
 * and its dock) through the transport's `optimistic` overlay: one guess per read the answer settles, drawn over that
 * read's last answer until `questions.answer` fails (every view shows the question waiting again) or, once it succeeded,
 * until the read answers again. The server stays authoritative: a guess never outlives the next read.
 */

/** What a person pressed on one question: the choices and typed words (none of either skips), and where it was asked. */
export interface PressedAnswer {
  readonly id: string
  readonly threadId: string | null
  /** The `questions.ask` call that asked it: the key of its thread card's `questions.batch` read. */
  readonly callId: string | null
  readonly selected: ReadonlyArray<string>
  readonly custom: string
}

const encodedInput = <I>(operation: OperationDef<I, unknown, unknown, UnaryKind>, input: I): Schema.Json =>
  Schema.encodeSync(Codecs.json(operation.input))(input)

/**
 * The answers of one read as a view draws them: the last answer a `remember`ed read kept, each optimistic guess on top,
 * then every change. Nothing on a client that remembers nothing (a scene, a playback): the view keeps its own reads.
 */
const watched = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, input: I): Stream.Stream<O> => {
  const watch = client.watch
  if (watch === undefined) return Stream.empty
  const decode = Schema.decodeUnknownOption(Codecs.json(operation.output))
  return watch(operation.id, encodedInput(operation, input)).pipe(
    Stream.filterMap(answer => Result.fromOption(answer === undefined ? Option.none() : decode(answer), () => answer)),
  )
}

/**
 * One read as its views draw it: the kernel's answer with every guess still pending on top, so a read that lands while
 * an answer is in flight does not draw the question waiting again. The answer as it came on a client that remembers nothing.
 */
const drawnRead = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, input: I) =>
  client.invoke(operation, input).pipe(
    Effect.flatMap(answer => {
      const watch = client.watch
      if (watch === undefined) return Effect.succeed(answer)
      const decode = Schema.decodeUnknownOption(Codecs.json(operation.output))
      // A watch draws the read's current answer first, at once: its head is what every view of the read shows now.
      return watch(operation.id, encodedInput(operation, input)).pipe(
        Stream.runHead,
        Effect.map(shown => Option.getOrElse(Option.flatMap(Option.flatMap(shown, Option.fromUndefinedOr), decode), () => answer)),
      )
    }),
  )

/** A guess at one read's answer, typed: an answer that does not decode is drawn as it came, never guessed over. */
const patchOf = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I, update: (answer: O) => O): OptimisticPatch => {
  const codec = Codecs.json(operation.output)
  const decode = Schema.decodeUnknownOption(codec)
  const encode = Schema.encodeSync(codec)
  return {
    operation: operation.id,
    input: encodedInput(operation, input),
    update: answer =>
      answer === undefined
        ? undefined
        : Option.match(decode(answer), {
            onNone: () => answer,
            onSome: decoded => encode(update(decoded)),
          }),
  }
}

const skippedBy = (pressed: PressedAnswer) => pressed.selected.length === 0 && pressed.custom === ''

/** A board row as the pressed answer leaves it: settled, answered by the viewer now. */
const settledRow = (options: { readonly row: QuestionRow; readonly pressed: PressedAnswer; readonly viewer: string; readonly now: number }): QuestionRow => {
  const pressed = options.pressed
  const skipped = skippedBy(pressed)
  const custom = pressed.custom === '' ? null : pressed.custom
  return {
    ...options.row,
    needsPerson: false,
    status: skipped ? 'skipped' : 'answered',
    mark: 'done',
    answeredAt: options.now,
    answer: {
      kind: skipped ? 'none' : pressed.selected.length > 0 ? 'choice' : 'text',
      text: [...pressed.selected, ...(custom === null ? [] : [`“${custom}”`])].join(', '),
      selected: pressed.selected,
      custom,
      by: options.viewer,
      at: options.now,
      messageId: null,
    },
  }
}

const settledQuestion = (options: { readonly question: Question; readonly pressed: PressedAnswer; readonly by: string; readonly now: number }): Question => ({
  ...options.question,
  status: skippedBy(options.pressed) ? 'skipped' : 'answered',
  answer: {
    selected: options.pressed.selected,
    custom: options.pressed.custom === '' ? null : options.pressed.custom,
    by: options.by,
    at: options.now,
  },
})

/** The board's row id of a question: `q:<question id>`. */
const rowIdOf = (questionId: string) => `q:${questionId}`

const boardPatches = (options: { readonly answers: ReadonlyArray<PressedAnswer>; readonly now: number }) => {
  const threads = [...new Set(options.answers.flatMap(pressed => (pressed.threadId === null ? [] : [pressed.threadId])))]
  const settle = (board: QuestionBoard): QuestionBoard => ({
    ...board,
    rows: board.rows.map(row => {
      const pressed = options.answers.find(each => rowIdOf(each.id) === row.id)
      return pressed === undefined ? row : settledRow({ row, pressed, viewer: board.viewer, now: options.now })
    }),
  })
  return [patchOf(questionsBoard, {}, settle), ...threads.map(threadId => patchOf(questionsBoard, { threadId }, settle))]
}

const threadPatches = (options: { readonly answers: ReadonlyArray<PressedAnswer>; readonly by: string; readonly now: number }) =>
  options.answers.flatMap(pressed => {
    if (pressed.threadId === null) return []
    const threadId = pressed.threadId
    const settle = (question: Question) => (question.id === pressed.id ? settledQuestion({ question, pressed, by: options.by, now: options.now }) : question)
    return [
      patchOf(questionsPending, { threadId }, questions => questions.filter(question => question.id !== pressed.id)),
      ...(pressed.callId === null ? [] : [patchOf(questionsBatch, { threadId, callId: pressed.callId }, questions => questions.map(settle))]),
    ]
  })

/**
 * Runs `write` (the `questions.answer` calls for `answers`) with each answer shown settled at once in the board, the
 * thread's waiting form and the asking call's card; a failure takes every guess back. A client without overlays just
 * writes.
 */
const answerOptimistically = <A, E, R>(options: {
  readonly client: TransportClient
  readonly answers: ReadonlyArray<PressedAnswer>
  readonly write: Effect.Effect<A, E, R>
}): Effect.Effect<A, E, R> => {
  const optimistic = options.client.optimistic
  if (optimistic === undefined) return options.write
  return Effect.flatMap(Clock.currentTimeMillis, now =>
    optimistic({
      patches: [...boardPatches({ answers: options.answers, now }), ...threadPatches({ answers: options.answers, by: options.client.participant.id, now })],
      write: options.write,
    }),
  )
}

export class AnswerOverlay {
  static readonly watched = watched
  static readonly drawnRead = drawnRead
  static readonly answerOptimistically = answerOptimistically
}
