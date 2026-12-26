import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Connection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Ref, type Scope, type Schema } from 'effect'
import * as Terminal from 'effect/Terminal'
import { sideChatAskExtension } from '../../../plugins/side-chat/src/contracts.ts'
import sideChatScreen from '../../../plugins/side-chat/src/tui/side-chat.ts'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Side chat screen's promote key only promotes an answer (VISION 3.24, the TUI half). A side chat's rows are the
 * summary, the question and its answer, and `p` on anything but an answer used to build an empty or wrong id and ask the
 * kernel to copy that. The row says whether it may be copied, so
 * the key reads it on the press and refuses the rest at once, without arming a confirmation it would then refuse; a real
 * answer still takes the confirmation and then one note in the parent thread.
 * The frames at 80×24 and 120×40 are the evidence, under `artifacts/g2-side-promotion/`.
 */

/** The thread screen and the side chat it promotes. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'side-chat'])

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

const at = 1
const authorOf = (kind: 'human' | 'agent') => ({ id: kind === 'human' ? 'you' : 'side-agent', kind, installation: null })
const textPart = (text: string) => ({ _tag: 'Text', text })

/** One message of the fixture side chat, as `threads.side.open` answers it. */
const messageOf = (input: { readonly id: string; readonly seq: number; readonly kind: 'human' | 'agent'; readonly parts: ReadonlyArray<Schema.Json> }) => ({
  id: input.id,
  thread: 'side-1',
  seq: input.seq,
  parts: input.parts,
  author: authorOf(input.kind),
  onBehalfOf: null,
  correlationId: 'fixture',
  at,
})

/** The question: a person's message, marked by the plugin's own ask part kind. */
const questionOf = (id: string, seq: number) =>
  messageOf({
    id,
    seq,
    kind: 'human',
    parts: [textPart('where should I look?'), { _tag: 'Extension', kind: sideChatAskExtension, data: { parentThreadId: 'parent-1', parentSeq: 1 } }],
  })

const toolOnlyOf = (id: string, seq: number) =>
  messageOf({ id, seq, kind: 'agent', parts: [{ _tag: 'ToolCall', callId: 'call-1', tool: 'read_file', input: { path: 'src/parser.ts' } }] })

const humanOf = (id: string, seq: number) => messageOf({ id, seq, kind: 'human', parts: [textPart('a person typed this into the side chat')] })

const answerOf = (id: string, seq: number) => messageOf({ id, seq, kind: 'agent', parts: [textPart('Read line buffering, not the parser.')] })

/** What `threads.side.open` answers for one side chat: the summary row's data, then one row per message. */
const opened: Schema.Json = {
  sideChat: { threadId: 'side-1', parentThreadId: 'parent-1', title: 'where should I look?', created: false, parentSeq: 1, createdAt: 0 },
  messages: [questionOf('m-question', 2), toolOnlyOf('m-tool', 3), humanOf('m-human', 4), answerOf('m-answer', 5)],
  leftOut: false,
}

/** One row the screen drew: what a key on it reads. */
type ScreenRow = ReturnType<typeof sideChatScreen.rows>[number]

const rowAt = (rows: ReadonlyArray<ScreenRow>, index: number) => {
  const row = rows[index]
  if (row === undefined) throw new Error(`the side chat screen drew no row ${index}: it drew ${rows.length}`)
  return row
}

const promoteAction = sideChatScreen.actions.find(action => action.key === 'p')
if (promoteAction === undefined) throw new Error('the side chat screen declares no `p` action to guard')

/** What `p` does on a row: its input, or the words it refuses with. */
const promoteOn = (row: ScreenRow) => {
  try {
    return { input: promoteAction.input(row), refusal: '' }
  } catch (error) {
    return { input: null, refusal: error instanceof Error ? error.message : String(error) }
  }
}

const rows = sideChatScreen.rows(opened)

/** Thread ids are minted per run: the evidence keeps the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts', 'g2-side-promotion')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}.txt`), `${clean(seen.text).trimEnd()}\n`)
  })

const settled = (seen: Seen) => seen.model.connection === 'ready'
/** The side-chat overlay itself, or `null` while something else is on screen. */
const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'side-chat' ? seen.model.overlay : null)

/** The screen, painted, on the row at `index`. */
const atRow = (seen: Seen, index: number) => {
  const overlay = screenOf(seen)
  return overlay !== null && settled(seen) && !overlay.loading && overlay.index === index
}

/** The first press of `p`: the confirmation card is up and nothing was sent. */
const armedAt = (seen: Seen, index: number) => {
  const overlay = screenOf(seen)
  return atRow(seen, index) && overlay !== null && overlay.confirming !== null
}

/**
 * The press on a row that is not an answer: refused in words at once, with no confirmation card to cancel first — the
 * row's own data is what says it takes no promote, so the answer to the question is known before the question is asked.
 */
const refusedAt = (seen: Seen, index: number) => {
  const overlay = screenOf(seen)
  return atRow(seen, index) && overlay !== null && overlay.confirming === null && overlay.error.includes('Select a side-chat answer')
}

const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

const answerText = 'Read line buffering, not the parser.'

/** The real connection with every call it carried kept, so "no promote was sent" is a fact about the run, not a guess. */
const recorded = (inner: Connection, calls: Ref.Ref<ReadonlyArray<string>>): Connection => ({
  ...inner,
  invokeEncoded: (operation, input) =>
    Effect.andThen(
      Ref.update(calls, all => [...all, operation]),
      inner.invokeEncoded(operation, input),
    ),
})

describe('the side chat screen copies only an answer', () => {
  it('refuses the summary, the question, a tool call and a person’s own message, and copies the answer', () => {
    const summary = promoteOn(rowAt(rows, 0))
    assert.include(summary.refusal, 'Select a side-chat answer', 'the summary says what this chat is about, not an answer')
    assert.isNull(summary.input, 'no id is built for a row with no message')

    const question = promoteOn(rowAt(rows, 1))
    assert.include(question.refusal, 'Select a side-chat answer', 'a question is not an answer')

    const toolOnly = promoteOn(rowAt(rows, 2))
    assert.include(toolOnly.refusal, 'Select a side-chat answer', 'a tool call has no words to copy')

    const human = promoteOn(rowAt(rows, 3))
    assert.include(human.refusal, 'Select a side-chat answer', 'a person’s own message is not the side chat’s answer')

    const answer = promoteOn(rowAt(rows, 4))
    assert.strictEqual(answer.refusal, '', 'an answer is the row the key wants')
    assert.deepStrictEqual(answer.input, { thread: 'parent-1', messageIds: ['m-answer'] }, 'the answer row names its own message')
  })

  live(
    'refuses the summary and the question on their own press without promoting, then promotes the answer',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const calls = yield* Ref.make<ReadonlyArray<string>>([])
        const connection = recorded(
          yield* bootedConnection({
            home,
            project: null,
            capabilities: ['models', 'agent-loop'],
            scripted: [{ text: ['noted'] }, { text: [answerText] }],
            onlyBuiltins: builtins,
          }),
          calls,
        )
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        // A thread is created by its first message, as a person starts one from the composer.
        yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')
        yield* term.type('the parser drops the last line')
        yield* term.press('return')
        yield* frameMatching(
          frames,
          seen => seen.model.selected !== null && settled(seen) && seen.model.run === null && seen.text.includes('✓ done'),
          'the thread and its settled turn',
        )
        // SAFETY: `threads.list` answers `{ threads: Thread[] }`; this test reads the one id it created.
        const listed = (yield* connection.invokeEncoded('threads.list', {})) as { readonly threads: ReadonlyArray<{ readonly id: string }> }
        const threadId = listed.threads[0]?.id ?? ''
        assert.notStrictEqual(threadId, '', 'the first message created the thread')

        // A question asked through the real operation: the side chat holds the question and its answer, so the screen
        // draws the summary, the question and the answer — one copyable row of the three.
        yield* connection.invokeEncoded('threads.side.ask', { thread: threadId, text: 'where should I look?', wait: true })

        const openSide = (columns: number) =>
          Effect.gen(function* () {
            yield* term.type('/side')
            yield* frameMatching(frames, seen => seen.text.includes('/side') && seen.model.focus === 'composer', 'the slash row')
            yield* term.press('return')
            return yield* frameMatching(
              frames,
              seen => atRow(seen, 0) && screenOf(seen)?.rows.length === 3 && seen.model.width === columns,
              'the side chat screen with the question and its answer',
            )
          })

        const closed = () => frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')

        // `p` on the summary: refused on that one press, and nothing reaches the kernel.
        const narrow = yield* openSide(80)
        assert.include(narrow.text, '◧ where should I look?', 'the summary row is the row under the cursor')
        yield* term.type('p')
        const refusedSummary = yield* frameMatching(frames, seen => refusedAt(seen, 0), 'the summary refusal')
        assert.include(refusedSummary.text, 'Select a side-chat answer', 'the key says what it wants instead of sending an empty id')
        yield* record('refused-summary-80x24', refusedSummary)

        // The same key on the question, at the wider terminal: a question is never offered back as a note.
        yield* term.press('escape')
        yield* closed()
        yield* term.resize(120, 40)
        yield* openSide(120)
        yield* term.press('down')
        yield* frameMatching(frames, seen => atRow(seen, 1), 'the question row')
        yield* term.type('p')
        const refusedQuestion = yield* frameMatching(frames, seen => refusedAt(seen, 1), 'the question refusal')
        assert.include(refusedQuestion.text, 'Select a side-chat answer')
        yield* record('refused-question-120x40', refusedQuestion)
        assert.notInclude(yield* Ref.get(calls), 'threads.side.promote', 'neither refusal sent a promote')

        // A real answer still takes the second press: the first arms the confirmation, the second copies it over.
        yield* term.press('down')
        yield* frameMatching(frames, seen => atRow(seen, 2), 'the answer row')
        yield* term.type('p')
        const asking = yield* frameMatching(frames, seen => armedAt(seen, 2) && seen.text.includes('any key cancels'), 'the promote confirmation')
        assert.include(asking.text, 'p again to run it', 'the confirmation says the second press runs it')
        assert.notInclude(yield* Ref.get(calls), 'threads.side.promote', 'the first press only asks')
        yield* term.type('p')
        const promoted = yield* frameMatching(frames, seen => shows(seen, 'promoted into'), 'the promote result')
        assert.include(promoted.text, 'threads.side.promote')
        yield* record('promoted-120x40', promoted)

        // The same result at the narrow terminal: both sizes are the recorded evidence.
        yield* term.resize(80, 24)
        const promotedNarrow = yield* frameMatching(frames, seen => shows(seen, 'promoted into') && seen.model.width === 80, 'the narrow result')
        yield* record('promoted-80x24', promotedNarrow)
        assert.include(yield* Ref.get(calls), 'threads.side.promote', 'the answer’s second press reached the kernel')

        // The thread gained exactly one note, the answer, and never the question.
        // SAFETY: `messages.list` answers `{ messages: Message[] }`; this test reads each message's text parts.
        const thread = (yield* connection.invokeEncoded('messages.list', { thread: threadId, limit: 100 })) as {
          readonly messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }>
        }
        const texts = thread.messages.map(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text ?? ''] : [])).join('\n'))
        const notes = texts.filter(entry => entry.includes('From a side chat'))
        assert.strictEqual(notes.length, 1, 'one answer was promoted, and the two refusals added nothing')
        assert.include(notes[0] ?? '', answerText, 'the note carries the answer')
        assert.isFalse(
          texts.some(entry => entry.includes('where should I look?')),
          'the question never entered the parent',
        )

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
