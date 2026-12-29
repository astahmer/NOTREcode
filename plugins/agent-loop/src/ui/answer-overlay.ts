import { Codecs } from '@notrecode/kernel/codecs'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import { AnswerData } from '@notrecode/runtime-contracts/context-cards'
import { ThreadBands, uiThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Deferred, Effect, Option, Result, Schema, Stream } from 'effect'
import type { Question, QuestionBoard, QuestionRow } from '../question-contracts.ts'
import { questionsBatch, questionsBoard, questionsPending } from '../question-contracts.ts'
import { questionBand } from '../ui-metadata.ts'

type TransportClient = KernelClient['Service']
type OptimisticPatch = Parameters<NonNullable<TransportClient['optimistic']>>[0]['patches'][number]

/**
 * A pressed answer shown at once in every view that reads the question (the Questions panel, the thread's question card
 * and its dock, the count in the thread's one line) through the transport's `optimistic` overlay: one guess per read the answer settles, drawn over that
 * read's last answer until `questions.answer` fails (every view shows the question waiting again) or, once it succeeded,
 * until the read is sent and answered again. The server stays authoritative: a guess never outlives the next read.
 */

/** What a person pressed on one question: the choices and typed words (none of either skips), and where it was asked. */
export interface PressedAnswer {
  readonly id: string
  readonly threadId: string | null
  /** The `questions.ask` call that asked it: the key of its thread card's `questions.batch` read. */
  readonly callId: string | null
  readonly selected: ReadonlyArray<string>
  readonly attachments?: NonNullable<Question['answer']>['attachments']
  readonly custom: string
}

const encodedInput = <I>(operation: OperationDef<I, unknown, unknown, UnaryKind>, input: I): Schema.Json =>
  Schema.encodeSync(Codecs.json(operation.input))(input)

/** How many `questions.board` inputs one connection remembers: the newest reads a view drew or watched. */
const rememberedBoardLimit = 50

/** A `questions.board` input a connection drew or watched, with its encoded key. */
interface RememberedBoardInput {
  readonly key: string
  readonly input: Schema.Json
}

// The `questions.board` inputs each connection drew or watched, newest last, keyed by the connection's `optimistic` (below).
const boardInputsOn = new WeakMap<NonNullable<TransportClient['optimistic']>, ReadonlyArray<RememberedBoardInput>>()

/** Remembers a board read's input on its connection, so a press can settle the read the view holds (`boardPatches`). */
const rememberBoardInput = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, encoded: Schema.Json) => {
  const optimistic = client.optimistic
  if (optimistic === undefined || operation.id !== questionsBoard.id) return
  const key = JSON.stringify(encoded)
  const kept = (boardInputsOn.get(optimistic) ?? []).filter(each => each.key !== key)
  boardInputsOn.set(optimistic, [...kept, { key, input: encoded }].slice(-rememberedBoardLimit))
}

/**
 * The answers of one read as a view draws them: the last answer a `remember`ed read kept, each optimistic guess on top,
 * then every change. Nothing on a client that remembers nothing (a scene, a playback): the view keeps its own reads.
 */
const watched = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, input: I): Stream.Stream<O> => {
  const watch = client.watch
  if (watch === undefined) return Stream.empty
  rememberBoardInput(client, operation, encodedInput(operation, input))
  const decode = Schema.decodeUnknownOption(Codecs.json(operation.output))
  return watch(operation.id, encodedInput(operation, input)).pipe(
    Stream.filterMap(answer => Result.fromOption(answer === undefined ? Option.none() : decode(answer), () => answer)),
  )
}

/** The key a read's input is watched and remembered under: its encoded input, as text. */
const keyOf = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I): string => JSON.stringify(encodedInput(operation, input))

/** A key written by `keyOf` back to its input: it is always valid JSON, so a decode that fails is a bug, not an input to show. */
const decodeKey = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** The answer a read's key watches, as every view of it draws it now: the head of the watch, each change after it. */
const watchedKey = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, key: string): Stream.Stream<O> => {
  const watch = client.watch
  if (watch === undefined) return Stream.empty
  const decode = Schema.decodeUnknownOption(Codecs.json(operation.output))
  return watch(operation.id, decodeKey(key)).pipe(
    Stream.filterMap(answer => Result.fromOption(answer === undefined ? Option.none() : decode(answer), () => answer)),
  )
}

/**
 * One read as its views draw it: the kernel's own answer (`board`) and the same answer with every guess still pending on
 * top (`drawn`), so a read that lands while an answer is in flight does not draw the question waiting again. On a client
 * that remembers nothing, `drawn` is `board`.
 */
const readPair = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, input: I) =>
  client.invoke(operation, input).pipe(
    Effect.flatMap(board => {
      const watch = client.watch
      if (watch === undefined) return Effect.succeed({ board, drawn: board })
      rememberBoardInput(client, operation, encodedInput(operation, input))
      const decode = Schema.decodeUnknownOption(Codecs.json(operation.output))
      // A watch draws the read's current answer first, at once: its head is what every view of the read shows now.
      return watch(operation.id, encodedInput(operation, input)).pipe(
        Stream.runHead,
        Effect.map(shown => ({ board, drawn: Option.getOrElse(Option.flatMap(Option.flatMap(shown, Option.fromUndefinedOr), decode), () => board) })),
      )
    }),
  )

/** The answer of one read as its views draw it (`readPair`'s `drawn`). */
const drawnRead = <I, O, E>(client: TransportClient, operation: OperationDef<I, O, E, UnaryKind>, input: I) =>
  readPair(client, operation, input).pipe(Effect.map(read => read.drawn))

/** A guess at one read's answer, typed: an answer that does not decode is drawn as it came, never guessed over. */
const patchOf = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I, update: (answer: O) => O): OptimisticPatch =>
  patchOfEncoded(operation, encodedInput(operation, input), update)

/** `patchOf` for an input already encoded, as a connection remembers it. */
const patchOfEncoded = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: Schema.Json, update: (answer: O) => O): OptimisticPatch => {
  const codec = Codecs.json(operation.output)
  const decode = Schema.decodeUnknownOption(codec)
  const encode = Schema.encodeSync(codec)
  return {
    operation: operation.id,
    input,
    update: answer =>
      answer === undefined
        ? undefined
        : Option.match(decode(answer), {
            onNone: () => answer,
            onSome: decoded => encode(update(decoded)),
          }),
  }
}

const skippedBy = (pressed: PressedAnswer) => pressed.selected.length === 0 && pressed.custom === '' && !pressed.attachments?.length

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
      text: [...pressed.selected, ...(pressed.attachments ?? []).map(file => file.name ?? file.uri), ...(custom === null ? [] : [`“${custom}”`])].join(', '),
      selected: pressed.selected,
      ...(pressed.attachments ? { attachments: pressed.attachments } : {}),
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
    ...(options.pressed.attachments ? { attachments: options.pressed.attachments } : {}),
    custom: options.pressed.custom === '' ? null : options.pressed.custom,
    by: options.by,
    at: options.now,
  },
})

/** The board's row id of a question: `q:<question id>`. */
const rowIdOf = (questionId: string) => `q:${questionId}`

const boardPatches = (options: {
  readonly answers: ReadonlyArray<PressedAnswer>
  readonly now: number
  readonly remembered: ReadonlyArray<RememberedBoardInput>
}) => {
  const threads = [...new Set(options.answers.flatMap(pressed => (pressed.threadId === null ? [] : [pressed.threadId])))]
  const settleRow = (row: QuestionRow, viewer: string) => {
    const pressed = options.answers.find(each => rowIdOf(each.id) === row.id)
    return pressed === undefined ? row : settledRow({ row, pressed, viewer, now: options.now })
  }
  // `opened` is the review window's row, on no page: a press settles it as it settles a page's row.
  const settle = (board: QuestionBoard): QuestionBoard => ({
    ...board,
    rows: board.rows.map(row => settleRow(row, board.viewer)),
    opened: board.opened === null ? null : settleRow(board.opened, board.viewer),
  })
  // Every input the connection drew or watched, the all-rows and thread reads among them, each patched once. A settled row
  // stays in its page with its new status: the panel keeps the rows of its tab and moves the counts.
  const inputs = new Map<string, Schema.Json>()
  for (const input of [{}, ...threads.map(threadId => ({ threadId }))]) inputs.set(JSON.stringify(input), input)
  for (const each of options.remembered) inputs.set(each.key, each.input)
  return [...inputs.values()].map(input => patchOfEncoded(questionsBoard, input, settle))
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

// Every answer this page pressed and no refusal took back, keyed by the connection's `optimistic`, which each view's
// client passes on unchanged: answers pressed one after another count together.
const pressedOn = new WeakMap<NonNullable<TransportClient['optimistic']>, Set<string>>()

/** What the thread's one line says of its questions, without the pressed ones (`questionBand`): the count falls at the press. */
const bandPatches = (options: { readonly client: TransportClient; readonly answers: ReadonlyArray<PressedAnswer>; readonly pressed: ReadonlySet<string> }) =>
  [...new Set(options.answers.flatMap(answer => (answer.threadId === null ? [] : [answer.threadId])))].map(threadId =>
    patchOf(uiThreadBands, { threadId }, views => {
      const waiting = options.client.remembered?.(questionsPending.id, encodedInput(questionsPending, { threadId }))
      if (!Array.isArray(waiting)) return views
      const isPressed = (question: Schema.Json) => options.pressed.has(String(AnswerData.at(question, 'id')))
      const own = ThreadBands.view(
        questionBand,
        waiting.filter(question => !isPressed(question)),
      )
      return views.flatMap(view => (view.id !== `${questionBand.plugin}.${questionBand.id}` ? [view] : own === null ? [] : [own]))
    }),
  )

/**
 * Runs `write` (the `questions.answer` calls for `answers`) with each answer shown settled at once in the board, the
 * thread's waiting form, the asking call's card and the thread's line; a failure takes every guess back. A client
 * without overlays just writes.
 */
const answerOptimistically = <A, E, R>(options: {
  readonly client: TransportClient
  readonly answers: ReadonlyArray<PressedAnswer>
  readonly write: Effect.Effect<A, E, R>
}): Effect.Effect<A, E, R> => {
  const optimistic = options.client.optimistic
  if (optimistic === undefined) return options.write
  return Effect.flatMap(Clock.currentTimeMillis, now => {
    const pressed = pressedOn.get(optimistic) ?? new Set<string>()
    pressedOn.set(optimistic, pressed)
    for (const answer of options.answers) pressed.add(answer.id)
    return optimistic({
      patches: [
        ...boardPatches({ answers: options.answers, now, remembered: boardInputsOn.get(optimistic) ?? [] }),
        ...threadPatches({ answers: options.answers, by: options.client.participant.id, now }),
        ...bandPatches({ client: options.client, answers: options.answers, pressed }),
      ],
      // Before the overlay redraws without this guess.
      write: options.write.pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            for (const answer of options.answers) pressed.delete(answer.id)
          }),
        ),
      ),
    })
  })
}

/**
 * Several answers of one form, sent by one `write`, which gives each answer's own result in the same order. All of them
 * show at once; a refused one comes back in every view by itself and the others stay answered. A write that fails as a
 * whole takes every one back.
 */
const answerTogether = Effect.fn('question answers together')(function* <A, E, R>(options: {
  readonly client: TransportClient
  readonly answers: ReadonlyArray<PressedAnswer>
  readonly write: Effect.Effect<ReadonlyArray<Result.Result<A, E>>, E, R>
}) {
  const written = yield* Deferred.make<ReadonlyArray<Result.Result<A, E>>, E>()
  const each = options.answers.map((answer, index) =>
    answerOptimistically({
      client: options.client,
      answers: [answer],
      write: Effect.flatMap(Deferred.await(written), results => {
        const result = results[index]
        return result === undefined ? Effect.die('questions.answerMany left an answer out') : Effect.fromResult(result)
      }),
    }).pipe(Effect.result),
  )
  // The guesses are placed before the write starts.
  const [results] = yield* Effect.all([Effect.all(each, { concurrency: 'unbounded' }), Deferred.into(options.write, written)], { concurrency: 'unbounded' })

  return results
})

export class AnswerOverlay {
  static readonly watched = watched
  static readonly keyOf = keyOf
  static readonly watchedKey = watchedKey
  static readonly readPair = readPair
  static readonly drawnRead = drawnRead
  static readonly answerOptimistically = answerOptimistically
  static readonly answerTogether = answerTogether
}
