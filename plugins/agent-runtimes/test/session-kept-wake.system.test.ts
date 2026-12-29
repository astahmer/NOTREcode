import { assert } from '@effect/vitest'
import { sessionMarkerKind } from '@notrecode/agent-runtime-contracts/ids'
import { agentRun } from '@notrecode/agent-loop'
import { instructionsPlugin } from '@notrecode/instructions'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { contributors } from './contributors.ts'
import { firstBootInSetup, live, messagesOf, partsOf, session } from './harness.ts'
import { countOf, eventually, turnHome } from './turn-home.ts'

/**
 * A Claude session opened by a turn that told it a document (a plugin's card) keeps that document across a wake: the
 * wake runs with the first turn's input and writes no second marker, and the next turn is not told the document again.
 * Before this, the wake's marker lacked the instructions, so the next turn repeated the document in its message.
 *
 * The landing gate runs this file for a change to 'plugins/agent-runtimes/src/turn.ts' or 'plugins/agent-runtimes/src/session-kept.ts'.
 */

const card = 'DRAW-A-CARD'

const say = (thread: string, text: string) => Effect.flatMap(Kernel, kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

const asked = (thread: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* say(thread, text)
    const run = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', wait: true })
    assert.strictEqual(run.state, 'completed')
  })

const runsOf = (thread: string) => Effect.flatMap(Kernel, kernel => kernel.invoke(runsList, { threadId: thread, limit: 50 }))

/** No run of the thread is left to read its session. */
const settled = (thread: string) =>
  eventually('every run of the thread ended', runsOf(thread), runs => runs.length > 0 && runs.every(run => RunStates.isTerminal(run.state)))

const newThread = Effect.flatMap(Kernel, kernel => Effect.map(kernel.invoke(threadsCreate, { title: 'kept across a wake' }), thread => thread.id))

/** What a session was told, as its marker says: the system text and the documents' hashes. */
const Told = Schema.Struct({ system: Schema.String, told: Schema.Record(Schema.String, Schema.String) })

/** A session marker's instructions, decoded at this boundary; null when the marker says none. */
const SessionMarker = Schema.Struct({ instructions: Schema.optional(Told) })

/** The instructions of every session marker the thread holds, in order: null for a marker that says none. */
const markersOf = (thread: string) =>
  Effect.map(messagesOf(thread), messages =>
    partsOf(messages).flatMap(part =>
      part._tag === 'Extension' && part.kind === sessionMarkerKind
        ? [Option.getOrNull(Option.flatMap(Schema.decodeUnknownOption(SessionMarker)(part.data), marker => Option.fromNullishOr(marker.instructions)))]
        : [],
    ),
  )

/**
 * The system text each CLI start appended, in order. The keeper starts the CLI itself, so the spawner never sees it: the
 * fake CLI records each start as `pid arguments`, one line per start, but a system prompt has line breaks of its own, so
 * a start is read from its pid line up to the next one.
 */
const appendedOf = (starts: ReadonlyArray<string>) => {
  const flag = '--append-system-prompt '
  return starts
    .join('\n')
    .split(/\n(?=\d+ -)/)
    .flatMap(record => {
      const at = record.indexOf(flag)
      return at < 0 ? [] : [record.slice(at + flag.length)]
    })
}

/** The newest session marker's instructions (what the session was told, and the messages it read since), decoded here. */
const InstructionsMarker = Schema.Struct({
  instructions: Schema.optional(Schema.Struct({ told: Schema.Record(Schema.String, Schema.String), said: Schema.optional(Schema.Array(Schema.String)) })),
})

const instructionsOf = (thread: string) =>
  Effect.map(messagesOf(thread), messages => {
    const markers = partsOf(messages).flatMap(part => (part._tag === 'Extension' && part.kind === sessionMarkerKind ? [part.data] : []))
    const newest = markers[markers.length - 1]
    return newest === undefined
      ? undefined
      : Option.getOrUndefined(Option.flatMap(Schema.decodeUnknownOption(InstructionsMarker)(newest), marker => Option.fromNullishOr(marker.instructions)))
  })

firstBootInSetup()

live(
  'a wake of a Claude session keeps the document it was told: one marker, the same instructions, and the next message does not repeat it',
  () => {
    const documents = new Map([['cards', card]])
    return Effect.gen(function* () {
      const home = yield* turnHome
      yield* session(
        {
          ...home.options,
          plugins: [instructionsPlugin({ home: home.dirs.home }), ...contributors(documents)],
        },
        Effect.gen(function* () {
          const thread = yield* newThread
          const before = (yield* runsOf(thread)).length
          yield* asked(thread, 'start a BACKGROUND task')
          const opened = yield* markersOf(thread)
          assert.lengthOf(opened, 1, 'the turn that opened the session wrote its marker')
          assert.include(opened[0]?.system ?? '', card, 'the marker says the session was told the card')
          // Other starts of the home (its own boot) carry other documents: only those with this card are the session's.
          const [first, ...rest] = appendedOf(yield* home.starts).filter(text => text.includes(card))
          assert.isDefined(first, 'the CLI was launched with the card in its system prompt')

          yield* home.endTask
          yield* eventually('the turn and its wake ran', runsOf(thread), runs => runs.length >= before + 2)
          // The report comes after the wake has started: the session's own init line is the one that would write a marker.
          yield* home.report
          yield* eventually('the report is posted', messagesOf(thread), messages => countOf(messages, 'noted the background result') === 1)
          yield* settled(thread)
          const wake = (yield* runsOf(thread)).find(run => run.runId.startsWith('wake-'))
          assert.strictEqual(wake?.state, 'completed', 'the wake ran to its end')
          const afterWake = yield* markersOf(thread)
          assert.lengthOf(afterWake, 1, 'the wake wrote no second marker')
          assert.deepStrictEqual(afterWake, opened, 'the marker keeps what the session was told')

          yield* asked(thread, 'the next question')
          yield* settled(thread)
          const messages = yield* messagesOf(thread)
          assert.strictEqual(countOf(messages, card), 0, 'the next message does not carry the card again')
          assert.strictEqual(countOf(messages, 'echo: the next question'), 1)
          assert.lengthOf(yield* markersOf(thread), 1)
          // A launch that starts after the wake repeats the first one's system text byte for byte; a warm process starts none.
          for (const text of rest) assert.strictEqual(text, first, 'a later launch keeps the same system text')
        }),
      )
    })
  },
  90_000,
)

/** A session marker's skill-names flag, decoded at this boundary. */
const SessionSkillMarker = Schema.Struct({ skillNamesOnly: Schema.optional(Schema.Boolean) })

/** The skill-names flag of every session marker the thread holds, in order: false for a marker that says none. */
const skillNamesOf = (thread: string) =>
  Effect.map(messagesOf(thread), messages =>
    partsOf(messages).flatMap(part =>
      part._tag === 'Extension' && part.kind === sessionMarkerKind
        ? [
            Option.getOrElse(
              Option.map(Schema.decodeUnknownOption(SessionSkillMarker)(part.data), marker => marker.skillNamesOnly === true),
              () => false,
            ),
          ]
        : [],
    ),
  )

live(
  'a wake of a session that a fresh turn opened writes no marker of its own: the fresh turn’s marker keeps the skill names and the card',
  () => {
    const documents = new Map([['cards', card]])
    return Effect.gen(function* () {
      const home = yield* turnHome
      yield* session(
        {
          ...home.options,
          plugins: [instructionsPlugin({ home: home.dirs.home }), ...contributors(documents)],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* newThread
          const before = (yield* runsOf(thread)).length
          // The only turn of the thread is a fresh one: its input carries the freshness cause the wake inherits.
          yield* say(thread, 'start a BACKGROUND task')
          const started = yield* kernel.invoke(agentRun, { threadId: thread, agent: 'claude-code', freshSession: true, wait: true })
          assert.strictEqual(started.state, 'completed')
          const opened = yield* markersOf(thread)
          assert.lengthOf(opened, 1, 'the fresh turn wrote its own marker')
          assert.include(opened[0]?.system ?? '', card, 'the marker says the session was told the card')

          yield* home.endTask
          yield* eventually('the turn and its wake ran', runsOf(thread), runs => runs.length >= before + 2)
          yield* home.report
          yield* eventually('the report is posted', messagesOf(thread), messages => countOf(messages, 'noted the background result') === 1)
          yield* settled(thread)
          const wake = (yield* runsOf(thread)).find(run => run.runId.startsWith('wake-'))
          assert.strictEqual(wake?.state, 'completed', 'the wake ran to its end')

          assert.deepStrictEqual(yield* markersOf(thread), opened, 'the wake wrote no marker beyond the fresh turn’s own')
          assert.deepStrictEqual(yield* skillNamesOf(thread), [true], 'the fresh turn’s marker keeps the skill names it was opened with')
        }),
      )
    })
  },
  90_000,
)

live(
  'a summary in a wake empties the documents the session read, once for two summaries, and the next message tells the changed document once',
  () => {
    const documents = new Map([['cards', card]])
    return Effect.gen(function* () {
      const home = yield* turnHome
      yield* session(
        {
          ...home.options,
          plugins: [instructionsPlugin({ home: home.dirs.home }), ...contributors(documents)],
        },
        Effect.gen(function* () {
          const thread = yield* newThread
          const before = (yield* runsOf(thread)).length
          // The first turn starts the background task; the wake that its report starts makes two summaries (WAKE-COMPACTS-TWICE).
          yield* asked(thread, 'start a BACKGROUND task WAKE-COMPACTS-TWICE')
          // The session reads the changed document in a message: a summary then marks it to be told again.
          documents.set('cards', 'DRAW-TWO-CARDS')
          yield* asked(thread, 'the second message')
          const told = countOf(yield* messagesOf(thread), 'DRAW-TWO-CARDS')
          assert.lengthOf(yield* markersOf(thread), 2, 'the message that told the changed document wrote its marker')

          yield* home.endTask
          yield* eventually('the turn and its wake ran', runsOf(thread), runs => runs.length >= before + 3)
          yield* home.report
          yield* eventually('the report is posted', messagesOf(thread), messages => countOf(messages, 'noted the background result') === 1)
          yield* settled(thread)

          // The two summaries of the wake write one marker: the summary that empties has nothing left to empty after it.
          const afterWake = yield* markersOf(thread)
          assert.lengthOf(afterWake, 3, 'the wake wrote one marker for its summaries, not one per summary')
          const newest = yield* instructionsOf(thread)
          assert.strictEqual(newest?.told['fixture:cards'], '', 'the summary marks the document to be told again')
          assert.deepStrictEqual(newest?.said ?? [], [], 'the summary leaves nothing said')
          assert.deepStrictEqual(yield* skillNamesOf(thread), [true, true, true], 'every marker, the summary’s too, keeps the skill names')

          yield* asked(thread, 'the next question')
          yield* settled(thread)
          const launches = (yield* home.starts)
            .join('\n')
            .split(/\n(?=\d+ -)/)
            .filter(record => record.includes(card))
          assert.include(launches[launches.length - 1] ?? '', 'skillOverrides', 'the next launch of the session lists the skills by name')
          assert.strictEqual(countOf(yield* messagesOf(thread), 'DRAW-TWO-CARDS') - told, 1, 'the next message tells the changed document once')
        }),
      )
    })
  },
  90_000,
)
