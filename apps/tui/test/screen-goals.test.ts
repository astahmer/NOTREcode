import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { type Goal, goalsList } from '@notrecode/goals/contracts'
import goalsScreen from '@notrecode/goals/tui/goals'
import { localConnection } from '@notrecode/sdk'
import type { Thread } from '@notrecode/threads/contracts'
import { Clock, Effect, Fiber, Ref, Schedule, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Goals screen: the installation's goals, across threads, not only the open thread's chip. `/goals` lists them with
 * their phase, rounds and why one stopped, `p` and `u` pause and resume the picked goal, `i` shows its history and Enter
 * opens the thread it works on. Completing a goal stays the human-only command (`/goal complete <evidence>`). Nothing is
 * mocked: the real goals plugin creates both goals, answers the list and takes the pause and the resume.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** The connection the TUI really drives, plus the operations it asked for: what "pressed once" means for a key. */
const recorded = (calls: Ref.Ref<ReadonlyArray<Call>>, connection: ReturnType<typeof localConnection>) => ({
  ...connection,
  invokeEncoded: (operation: string, input: Schema.Json) =>
    connection.invokeEncoded(operation, input).pipe(Effect.tap(() => Ref.update(calls, all => [...all, { operation, input }]))),
})

const of = (calls: ReadonlyArray<Call>, operation: string) => calls.filter(call => call.operation === operation)

/** The next wall-clock millisecond after `at`: the fixture gives each created row a distinct time instead of ties sorted by a random id. */
const laterThan = (at: number) => Clock.currentTimeMillis.pipe(Effect.repeat({ schedule: Schedule.spaced('1 millis'), until: now => now > at }))

/** Goal and thread ids are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>').replace(/[0-9a-f]{8}/gu, '<id>')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'goals' && settled(seen)
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.length : 0)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The inbox off keeps the sidebar to the threads this test makes; the goals plugin is on by default in every profile. */
// A goal's rounds run as automation: the loop's own agent names the model they run on.
const config = { plugins: { builtin: { inbox: { enabled: false }, 'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } } } } }

describe('the goals screen', () => {
  live(
    'lists every goal across threads, pauses and resumes the picked one, and shows its history',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const connection = recorded(calls, localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['Ready.'] }] }))
        yield* Effect.addFinalizer(() => connection.close)

        // Two goals on two threads, neither started: a goal's first round runs a turn, which is not what this screen reads.
        // SAFETY: `threads.create` answers the `Thread` it made; this test reads its id.
        const watcher = (yield* connection.invokeEncoded('threads.create', { title: 'Fix the flaky watcher test' })) as Thread
        yield* laterThan(watcher.updatedAt)
        // SAFETY: as above, for the second thread.
        const inbox = (yield* connection.invokeEncoded('threads.create', { title: 'Port the inbox to the TUI' })) as Thread
        // SAFETY: `goals.create` answers the `Goal` it made; this test reads its createdAt.
        const first = (yield* connection.invokeEncoded('goals.create', {
          threadId: watcher.id,
          objective: 'Make the watcher test deterministic',
          start: false,
        })) as Goal
        yield* laterThan(first.createdAt)
        // SAFETY: `goals.create` answers the `Goal` it made; this test reads its id.
        const second = (yield* connection.invokeEncoded('goals.create', {
          threadId: inbox.id,
          objective: 'Port the inbox screen to the TUI',
          start: false,
        })) as Goal

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/goals` reads goals.list with no thread: both goals are rows, each under the phase it is in.
        yield* term.type('/goals')
        yield* frameMatching(frames, seen => seen.text.includes('/goals') && seen.model.focus === 'composer' && settled(seen), 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen) && rowsOf(seen) === 2, 'the goal rows')
        assert.include(opened.text, 'Goals · active · 2', 'both goals are active, in one section')
        assert.include(opened.text, '● Port the inbox screen to the TUI', 'the newest goal is the first row')
        assert.include(opened.text, '● Make the watcher test deterministic', 'a goal of another thread is listed too')
        assert.include(opened.text, 'active · 0/20', 'a goal that has not started says how many rounds it has')
        assert.include(opened.text, inbox.id.slice(0, 8), 'the row names the thread it works on')
        assert.include(opened.text, watcher.id.slice(0, 8), 'each row names its own thread')
        assert.include(opened.text, '[p] Pause  [u] Resume  [i] Progress  [esc] close')
        assert.deepStrictEqual(of(yield* Ref.get(calls), 'goals.list').length, 1, 'the screen read the list once')
        yield* snapshot('goals', opened)

        // `p` pauses the row under the cursor — once: a second pause of the same goal is refused, not another pause.
        yield* term.type('p')
        const paused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('Goals · paused · 2') && seen.text.includes('◐ Port the inbox screen to the TUI'),
          'the paused row',
        )
        assert.include(paused.text, '● Make the watcher test deterministic', 'the other goal is untouched')
        assert.include(paused.text, 'paused · 0/20 · user')
        assert.deepStrictEqual(of(yield* Ref.get(calls), 'goals.pause'), [{ operation: 'goals.pause', input: { id: second.id } }])
        yield* snapshot('goals-paused', paused)

        // `i` shows the picked goal's own history from goals.get: what each round did and who paused it.
        yield* term.type('i')
        const progress = yield* frameMatching(frames, seen => shows(seen, 'paused · round 0/20'), 'the goal in full')
        assert.include(progress.text, '◐ Port the inbox screen to the TUI')
        assert.include(progress.text, 'user: paused by ', 'the history says why it stopped')
        assert.include(progress.text, 'created · ')
        assert.include(progress.text, 'paused · ')
        assert.include(progress.text, 'goals.get', 'the result names the operation it ran')
        yield* snapshot('goals-progress', progress)

        // Esc returns to the list, `u` resumes the same goal once, and the row goes back to the active section.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('Goals · paused · 2'), 'the list again')
        yield* term.type('u')
        const resumed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('Goals · active · 2') && seen.text.includes('● Port the inbox screen to the TUI'),
          'the resumed row',
        )
        assert.deepStrictEqual(of(yield* Ref.get(calls), 'goals.resume'), [{ operation: 'goals.resume', input: { id: second.id } }])
        assert.deepStrictEqual(of(yield* Ref.get(calls), 'goals.pause'), [{ operation: 'goals.pause', input: { id: second.id } }], 'one press, one pause')
        yield* snapshot('goals-resumed', resumed)

        // Enter opens the goal's thread through the TUI's own open-thread command, not a command of this screen.
        yield* term.press('return')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && seen.model.selected === inbox.id, 'the goal thread')

        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    60_000,
  )
})

/**
 * What a stopped goal says on its row. The plugin pauses a goal that produced nothing new for `stallRounds` rounds with
 * the reason code `stalled`, and blocks one out of rounds with `round-limit` (`plugins/goals/src/rules.ts`): both are one
 * line on the row, so a person reads why it stopped without opening anything. Rounds are always shown as started/allowed.
 */
describe('a stopped goal', () => {
  const goal = (change: Partial<Goal>): Goal => ({
    id: 'goal-stalled-0123',
    threadId: 'thread-watcher-0123',
    objective: 'Make the watcher test deterministic',
    phase: 'active',
    revision: 1,
    rounds: 0,
    maxRounds: 20,
    idleRounds: 0,
    blockReports: 0,
    reason: null,
    evidence: null,
    triggerId: 'trigger-0123',
    budgetId: null,
    owner: 'local',
    createdBy: 'local',
    createdAt: 0,
    updatedAt: 0,
    ...change,
  })

  it('says why it stopped on its row, and sections the rows by phase', () => {
    const stall = goal({
      phase: 'paused',
      rounds: 4,
      idleRounds: 3,
      reason: { code: 'stalled', message: '3 rounds in a row produced no new messages, evidence or diff' },
    })
    const limit = goal({
      id: 'goal-limit-4567',
      threadId: 'thread-inbox-4567',
      objective: 'Port the inbox screen to the TUI',
      phase: 'blocked',
      rounds: 2,
      maxRounds: 2,
      reason: { code: 'round-limit', message: 'all 2 rounds ran without the goal complete' },
    })
    const rows = goalsScreen.rows([stall, limit])
    const [stalled, outOfRounds] = rows
    if (stalled === undefined || outOfRounds === undefined) throw new Error('both goals became a row')

    assert.deepStrictEqual(
      rows.map(row => row.section),
      ['paused', 'blocked'],
      'Tab moves between the phases the rows are in',
    )
    assert.include(stalled.label, '◐ Make the watcher test deterministic')
    assert.include(stalled.detail, 'paused · 4/20 · 3 idle · stalled', 'a stalled goal says so on its row')
    assert.include(stalled.detail, 'thread-w', 'the row names the thread it works on')
    assert.include(outOfRounds.detail, 'blocked · 2/2 · round-limit', 'a goal out of rounds says that instead')
    assert.strictEqual(goalsScreen.open?.(stalled), 'thread-watcher-0123', 'Enter opens the goal’s thread')
    assert.deepStrictEqual(
      goalsScreen.actions.map(action => action.key),
      ['p', 'u', 'i'],
      'completing is a person’s command, not a key here',
    )
    assert.strictEqual(goalsScreen.load.operation, goalsList.id)
  })
})
