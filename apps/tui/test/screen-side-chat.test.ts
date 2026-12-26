import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Side chat screen (VISION 3.24, the TUI half): a fork of the open thread that only reads and never
 * posts into it. `/side` opens it, its rows are the side chat's own messages, `a` opens the ask form and `p`
 * promotes the selected answer into the thread. Nothing is mocked: the real side-chat plugin answers and the real threads
 * plugin holds both threads.
 */

/** The thread screen and the side chat it opens. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'side-chat'])

/** Thread ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'side-chat' && seen.model.overlay.rows.length >= 1 && settled(seen)

/** The screen with the model resolved, the side chat not listed beside its thread: the frame a snapshot can hold. */
const opened = (seen: Seen) => inScreen(seen) && seen.text.includes('◧ Side chat') && seen.text.includes('threads 1') && seen.text.includes(' default ')
const inForm = (seen: Seen) => seen.model.overlay._tag === 'OpForm' && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

const answerText = 'Read line buffering, not the parser.'

describe('the side chat screen', () => {
  live(
    'opens the side chat of the current thread, shows its answer, and promotes it into the thread',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['noted'] }, { text: [answerText] }],
          onlyBuiltins: builtins,
        })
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

        // `/side` opens the side chat about that thread: the real plugin forks the thread on first open.
        yield* term.type('/side')
        // The list needs the exposed operations, which arrive after the first frame: type, then press once it shows.
        yield* frameMatching(frames, seen => seen.text.includes('/side') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const shown = yield* frameMatching(frames, opened, 'the side chat screen')
        assert.include(shown.text, '◧ Side chat', 'a side chat nobody asked anything has no name of its own yet')
        assert.include(shown.text, 'shares messages 1–', 'the row says how much of the thread it shares')
        assert.include(shown.text, '[a] Ask in the side chat', 'the ask key is offered')
        yield* snapshot('side-chat', shown)

        // `a` opens the ask form for the real operation, the thread it reads already filled in.
        yield* term.type('a')
        const form = yield* frameMatching(frames, inForm, 'the ask form')
        assert.include(form.text, 'threads.side.ask')
        assert.include(form.text, threadId)
        yield* snapshot('side-chat-form', form)
        // Esc goes back to the screen the form was opened from, not to the composer behind it.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen), 'the screen after the form')
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')

        // A question asked through the same operation the form calls: the answer becomes a row of this screen.
        yield* connection.invokeEncoded('threads.side.ask', { thread: threadId, text: 'where should I look?', wait: true })
        yield* term.type('/side')
        yield* frameMatching(frames, seen => seen.text.includes('/side') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const answered = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length >= 3,
          'the question and its answer as rows',
        )
        yield* snapshot('side-chat-answer', answered)

        // `p` asks for confirmation, then promotes the selected answer: the thread gains one note, and the view says which.
        yield* term.press('down', 'down')
        yield* term.type('p')
        yield* frameMatching(frames, seen => seen.text.includes('any key cancels'), 'the promote confirmation')
        yield* term.type('p')
        const promoted = yield* frameMatching(frames, seen => shows(seen, 'promoted into'), 'the promote result')
        assert.include(promoted.text, 'threads.side.promote')
        yield* snapshot('side-chat-promoted', promoted)

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after the result')
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('side-chat-wide', wide)

        // The thread itself kept its own messages plus the one note, and the side thread holds the answer.
        // SAFETY: `messages.list` answers `{ messages: Message[] }`; this test reads each message's text parts.
        const thread = (yield* connection.invokeEncoded('messages.list', { thread: threadId, limit: 100 })) as {
          readonly messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }>
        }
        const texts = thread.messages.map(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text ?? ''] : [])).join('\n'))
        assert.isTrue(
          texts.some(entry => entry.includes('From a side chat')),
          'the parent gained the promoted note',
        )
        assert.isFalse(
          texts.some(entry => entry.includes('where should I look?')),
          'the question never entered the parent',
        )

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
