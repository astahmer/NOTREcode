import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import type { Connection } from '@notrecode/sdk/client'
import { Effect, Fiber, Schedule, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'
import { RunStates } from '@notrecode/runs/contracts'

/**
 * The Best of screen (SS13, the TUI half of the panel): one task fanned out to N attempts, each in its own thread, listed
 * with the batch it belongs to. Enter reads the batch (`bestof.get`), `c` the comparison's ranking, `K` keeps the attempt
 * under the cursor after a second press (`bestof.discard` for its siblings) and `x` cancels a running fan-out after a
 * second press (`bestof.cancel`). Nothing is mocked: the real best-of plugin answers, and the real runs plugin holds the
 * attempts' runs.
 *
 * The batch runs in `shared` mode, because the local runtime this test boots ships no workspace plugin: the discard
 * outcome is the plugin's own refusal, `shared workspace: this attempt has no workspace of its own to remove`, which is
 * still the frame that names every attempt it would have removed. The removal itself is proven in
 * `plugins/best-of/test/best-of.test.ts` against real JJ workspaces.
 */

/** The thread screen, the fan-out it opens and the usage its comparison reads. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'best-of', 'usage'])

/** Ids and stamps are minted per run, so the snapshots keep the frame's shape with every id token and moment folded. */
const clean = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\b[0-9a-f]{8,}\b/gu, '<id>')
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}|\d{4}-[\d\-: ]*(?=…)/gu, '<at>')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-bestof-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'best-of' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
/** The armed confirmation the row under the cursor waits on: `null` until a key that removes or stops something is pressed once. */
const arming = (seen: Seen) => (screenOf(seen)?.confirming ?? null) !== null && settled(seen)
const atIndex = (index: number) => (seen: Seen) => settled(seen) && screenOf(seen)?.index === index
const shows = (seen: Seen, operation: string, text: string) =>
  settled(seen) && seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && seen.text.includes(text)
/** A result's own text, before the frame's edge cuts it: a hint at the end of a long line is still on it. */
const resultText = (seen: Seen) => (seen.model.overlay._tag === 'OpResult' ? seen.model.overlay.text : '')

/** The in-process channel this test drives the TUI through. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** One task, two attempts, no workspace of its own: the fan-out the screen lists and decides on. */
const task = 'Fix the failing parser test.'

const config = { plugins: { builtin: { inbox: { enabled: false }, 'best-of': { enabled: true, config: { stagger: { enabled: false } } } } } }

/** Three turns: the coordinator's own message, then one per attempt. */
const scripted = [{ text: ['On it.'] }, { text: ['Line buffering, not the parser.'] }, { text: ['Read the buffer once.'] }]

const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) })
const Started = Schema.Struct({ batch: Schema.Struct({ id: Schema.String }) })
const Attempts = Schema.Struct({ candidates: Schema.Array(Schema.Struct({ state: Schema.String })) })

/** The TUI, its terminal and its frames on one scratch home with the best-of built-in on. */
const boot = (size: { readonly columns: number; readonly rows: number }) =>
  Effect.gen(function* () {
    const home = yield* scratchHome(config)
    const connection = yield* bootedConnection({ home, project: null, capabilities: ['models', 'agent-loop'], onlyBuiltins: builtins, scripted })
    yield* Effect.addFinalizer(() => connection.close)
    const term = yield* makeTestTerminal(size)
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, settled, 'the ready runtime')

    return { connection, term, frames, tui }
  })

/**
 * Waits until every attempt's run reached a terminal state, by asking the same `bestof.compare` the screen's `c` reads:
 * a comparison drawn while a turn still moves would make the frame depend on how fast this machine is.
 */
const untilSettled = (connection: Connection, batch: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const settled = (compared: typeof Attempts.Type) => compared.candidates.length > 0 && compared.candidates.every(entry => RunStates.isTerminal(entry.state))
    const compared = yield* connection
      .invokeEncoded('bestof.compare', { batch })
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Attempts)),
        Effect.orDie,
        Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: settled, times: 399 }),
      )
    if (settled(compared)) return
    return yield* Effect.die(new Error(`no attempt of ${batch} settled after 10 s`))
  })

/** The coordinator thread: its first message is what creates it, as a person starts one from the composer. */
const coordinatorThread = (
  term: Effect.Success<ReturnType<typeof boot>>['term'],
  frames: Effect.Success<ReturnType<typeof boot>>['frames'],
  connection: Connection,
) =>
  Effect.gen(function* () {
    yield* term.type('the parser drops the last line')
    yield* term.press('return')
    yield* frameMatching(frames, seen => seen.model.selected !== null && settled(seen) && seen.text.includes('✓ done'), 'the thread and its settled turn')
    const listed = yield* connection.invokeEncoded('threads.list', {}).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Threads)), Effect.orDie)

    const id = listed.threads[0]?.id ?? ''
    assert.notStrictEqual(id, '', 'the first message created the coordinator thread')
    return id
  })

/** The batch the screen works on, started through the same operation `notre best-of start` calls. */
const startBatch = (connection: Connection, threadId: string) =>
  Effect.gen(function* () {
    const started = yield* connection
      .invokeEncoded('bestof.start', { threadId, task, count: 2, workspace: 'shared', stagger: { enabled: false } })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Started)), Effect.orDie)
    yield* untilSettled(connection, started.batch.id)

    return started.batch.id
  })

/** `/bestof` typed into the composer: Enter runs the screen row the slash menu names. */
const openBestOf = (term: Effect.Success<ReturnType<typeof boot>>['term'], frames: Effect.Success<ReturnType<typeof boot>>['frames']) =>
  Effect.gen(function* () {
    yield* term.type('/bestof')
    // The list needs the exposed operations, which arrive after the first frame: type, then press once it shows.
    yield* frameMatching(frames, seen => seen.text.includes('/bestof') && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')
    return yield* frameMatching(frames, inScreen, 'the best-of screen')
  })

describe('the best-of screen', () => {
  live(
    'lists the fan-out and its attempts, reads one, compares them, keeps an attempt after a second press and cancels the batch',
    () =>
      Effect.gen(function* () {
        const { connection, term, frames, tui } = yield* boot({ columns: 80, rows: 24 })
        const thread = yield* coordinatorThread(term, frames, connection)
        yield* startBatch(connection, thread)

        const opened = yield* openBestOf(term, frames)
        yield* snapshot('screen', opened)
        assert.include(opened.text, 'Best of · open · 3', 'the batch row and one row per attempt')
        assert.include(opened.text, `▤ ${task}`, 'the batch row names the task every attempt was given')
        assert.include(opened.text, '2 attempts · open', 'the batch row says how many attempts it started and its state')
        assert.include(opened.text, '1. candidate 1', 'an attempt row names the attempt')
        assert.include(screenOf(opened)?.rows[1]?.detail ?? '', 'no workspace of its own', 'a shared batch says the attempt has no workspace to remove')
        assert.include(opened.text, '[K] Keep twice', 'keep asks twice, and the footer says so')
        assert.include(opened.text, '[x] Cancel twice', 'cancel asks twice too')

        // Enter on the batch row reads it: every attempt's thread, run, model and workspace.
        yield* term.press('return')
        const shown = yield* frameMatching(frames, seen => shows(seen, 'bestof.get', task), 'the opened batch')
        assert.include(shown.text, 'bestof.get', 'the result names the operation it ran')
        assert.include(shown.text, '1. candidate 1 · run ', 'the batch names each attempt it holds')
        assert.include(shown.text, 'c compares the attempts side by side', 'and the one key that reads the evidence')
        yield* snapshot('get', shown)

        // `c` is the comparison: each attempt's state, diffstat, checks, and the ranking with the reason behind it.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list again')
        yield* term.type('c')
        const compared = yield* frameMatching(frames, seen => shows(seen, 'bestof.compare', 'ranks first'), 'the comparison')
        assert.include(compared.text, '2 attempts · ranked, nothing decided', 'the comparison decides nothing by itself')
        assert.include(compared.text, 'completed', 'each attempt says what state its run reached')
        assert.include(compared.text, '#1 candidate', 'the ranking names its first attempt')
        yield* snapshot('compare', compared)

        // `K` on an attempt keeps it: the first press only arms, the second runs `bestof.discard` for the siblings.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list again')
        yield* term.press('down')
        const onAttempt = yield* frameMatching(frames, atIndex(1), 'the attempt row')
        assert.include(onAttempt.text, '1. candidate 1', 'the cursor sits on the first attempt, not the batch row')
        // `k` moves the cursor in a screen; the capital is the one key that reaches the action.
        yield* term.type('K')
        const armedKeep = yield* frameMatching(frames, arming, 'the armed keep')
        assert.include(armedKeep.text, 'press K again to run it', 'the first press runs nothing')
        assert.include(armedKeep.text, 'any other key cancels', 'and any other key leaves every workspace alone')
        yield* snapshot('keep-arm', armedKeep)

        yield* term.type('K')
        const kept = yield* frameMatching(frames, seen => shows(seen, 'bestof.discard', 'kept candidate 1'), 'the kept attempt')
        assert.include(kept.text, 'bestof.discard', 'the result names the operation it ran')
        assert.include(kept.text, '✗ candidate 2 · shared workspace', 'every attempt it would remove is named, with why it stayed')
        assert.include(resultText(kept), 'notre landing enqueue <thread>', 'the kept attempt names how it lands')
        yield* snapshot('keep', kept)

        // `x` twice cancels the batch: nothing it started keeps going, and every attempt stays as evidence.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the list again')
        yield* term.press('up')
        yield* frameMatching(frames, atIndex(0), 'the batch row')
        yield* term.type('x')
        const armedCancel = yield* frameMatching(frames, arming, 'the armed cancel')
        assert.include(armedCancel.text, 'press x again to run it', 'the first press runs nothing')
        yield* snapshot('cancel-arm', armedCancel)

        yield* term.type('x')
        const cancelled = yield* frameMatching(frames, seen => shows(seen, 'bestof.cancel', 'is marked stopped'), 'the cancelled batch')
        assert.include(cancelled.text, 'bestof.cancel', 'the result names the operation it ran')
        // The attempts already finished, so the frame says exactly that instead of claiming it stopped a run.
        assert.include(resultText(cancelled), 'the batch is marked stopped', 'a cancel marks the batch cancelled')
        assert.include(resultText(cancelled), 'as evidence', 'and keeps what it started')
        yield* snapshot('cancel', cancelled)

        // Back on the reloaded screen the batch moved to its own section, and a second cancel is refused on its first
        // press, without asking to confirm: the first one ran exactly once.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('Best of · stopped · 3'), 'the cancelled section')
        assert.include(reloaded.text, '2 attempts · stopped', 'the batch row says it was cancelled')
        yield* snapshot('cancelled', reloaded)

        yield* term.type('x')
        const refusedAtOnce = yield* frameMatching(frames, seen => settled(seen) && (screenOf(seen)?.error ?? '') !== '', 'the refusal')
        assert.isNull(screenOf(refusedAtOnce)?.confirming ?? null, 'a refused cancel never arms')
        const refusal = screenOf(refusedAtOnce)?.error ?? ''
        assert.include(refusal, 'that fan-out is stopped already', 'a second cancel of the same batch is refused')
        assert.include(refusal, 'notre best-of start', 'and names what starts another fan-out')

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('screen-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite, runs two scripted agent turns and drives the TUI's real loop.
    60_000,
  )

  live(
    'says how to start a fan-out when the thread has none, and refuses its keys on that row',
    () =>
      Effect.gen(function* () {
        const { term, frames, tui } = yield* boot({ columns: 80, rows: 24 })
        const opened = yield* openBestOf(term, frames)
        yield* snapshot('empty', opened)
        assert.include(opened.text, '○ no fan-out yet', 'the empty list is one row, not a blank panel')
        assert.include(screenOf(opened)?.rows[0]?.detail ?? '', 'notre best-of start --task', 'the row names the command that fills it')

        // The row names no attempt: every key that would decide something says what to run first instead of a dead end,
        // on the first press, before any confirmation is asked.
        yield* term.type('K')
        const refused = yield* frameMatching(frames, seen => settled(seen) && (screenOf(seen)?.error ?? '') !== '', 'the refusal')
        assert.isNull(screenOf(refused)?.confirming ?? null, 'a refused keep never arms')
        assert.include(screenOf(refused)?.error ?? '', 'nothing to act on yet', 'keep refuses the row that names no attempt')
        assert.include(screenOf(refused)?.error ?? '', 'notre best-of start --task', 'and names the command that starts one')
        yield* snapshot('empty-refused', refused)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    40_000,
  )
})
