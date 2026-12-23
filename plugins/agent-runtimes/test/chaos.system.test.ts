import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Host } from '@notrecode/host'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Path, Schedule, type Scope } from 'effect'
import { gone, keeperOf, messagesOf, scratch, session, textOf } from './harness.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The chaos matrix of plans/work/runtime-hardening.md §2.2 (R4): one process killed (`SIGKILL`) at one step of a turn.
 * Each cell names the test that proves it. A cell owned elsewhere links to that test rather than copying it (rule 15),
 * a cell nothing proves yet names the plan row that will. Every cell asserts the same three things: the thread holds the
 * answer once or never, the run settles in one of completed / failed / cancelled / delivery uncertain, and no process
 * of the scratch home stays behind.
 */
type Victim = 'server' | 'keeper' | 'cli'
/** `displaced`: not killed: another reader attaches to the same session keeper, and the turn keeps its own (it was cut off until 63fd1e25). */
type Step = 'before-launch' | 'mid-turn' | 'waiting-approval' | 'posted-not-acked' | 'acked-not-done' | 'wake-pending' | 'displaced'
type Cell = { readonly victim: Victim; readonly step: Step; readonly mode: 'per-turn' | 'warm'; readonly owner: string }

const cells: ReadonlyArray<Cell> = [
  { victim: 'server', step: 'before-launch', mode: 'per-turn', owner: 'keeper.system: a server that cannot record the launch never starts the CLI' },
  { victim: 'server', step: 'mid-turn', mode: 'per-turn', owner: 'external-receipt-recovery.system: a drive lost after its dispatch reports the uncertainty' },
  { victim: 'server', step: 'waiting-approval', mode: 'per-turn', owner: 'keeper.system: a hand-over while the CLI asks' },
  { victim: 'server', step: 'posted-not-acked', mode: 'per-turn', owner: 'keeper-delivery.system: a server that dies after posting a line' },
  { victim: 'server', step: 'mid-turn', mode: 'warm', owner: 'claude-live.system: the next drive re-attaches to the live session' },
  { victim: 'server', step: 'wake-pending', mode: 'warm', owner: 'claude-live.system: a wake pending when the server stopped' },
  { victim: 'server', step: 'displaced', mode: 'warm', owner: 'claude-live.system: a reader attaching beside a live turn' },
  { victim: 'keeper', step: 'mid-turn', mode: 'per-turn', owner: 'chaos.system: a keeper killed mid-turn while its server lives' },
  { victim: 'keeper', step: 'waiting-approval', mode: 'per-turn', owner: 'keeper.system: a keeper killed while its CLI asks' },
  { victim: 'keeper', step: 'acked-not-done', mode: 'per-turn', owner: 'keeper-delivery.system: a keeper that dies too leaves its spool' },
  { victim: 'keeper', step: 'acked-not-done', mode: 'warm', owner: 'claude-live.system: a session keeper that died after the answer' },
  { victim: 'keeper', step: 'mid-turn', mode: 'warm', owner: 'claude-live.system: a session keeper that died before the answer' },
  { victim: 'keeper', step: 'wake-pending', mode: 'warm', owner: 'claude-live.system: a session keeper killed while a background task is pending' },
  { victim: 'cli', step: 'mid-turn', mode: 'per-turn', owner: 'chaos.system: a CLI killed mid-turn' },
  { victim: 'cli', step: 'waiting-approval', mode: 'per-turn', owner: 'keeper.system: a keeper killed while its CLI asks' },
  { victim: 'cli', step: 'mid-turn', mode: 'warm', owner: 'claude-live.system: a warm CLI killed mid-turn' },
]

/**
 * Slow, not dead: a provider read that does not answer in time at a step of the turn. A turn never waits on one
 * (runtime-hardening §1 I: a busy machine's 5 s quota probe refused every strict turn until l-hot1-quota-probe).
 */
const slowCells: ReadonlyArray<{ readonly read: string; readonly step: string; readonly owner: string }> = [
  {
    read: 'quota',
    step: 'admission',
    owner:
      'plugins/ai-accounts/test/accounts.test.ts: a strict turn on a picked, never-read account whose CLI answers only after 6 s runs as unknown and spawns no CLI',
  },
]

const timeout = 40_000
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const settled = ['completed', 'failed', 'cancelled'] as const
const countOf = (text: string, needle: string) => text.split(needle).length - 1

/** A hanging CLI turn under its keeper: the run, its keeper record and the drive that follows it. */
const hangingTurn = (home: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const host = yield* Host
    const thread = yield* kernel.invoke(threadsCreate, { title: 'chaos' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work' }] })
    const runId = WallClock.randomId()
    const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
    const record = yield* keeperOf(home, runId)
    // Golden rule 13 even when an assertion fails first: nothing this case started outlives it.
    yield* Effect.addFinalizer(() =>
      Effect.andThen(
        host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
        host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
      ),
    )

    return { threadId: thread.id, runId, record, drive }
  })

/** The run once it settled, read again until its state is terminal. */
const settledRun = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel
      .invoke(runsGet, { runId })
      .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => settled.some(state => state === run.state) }), Effect.timeout('20 seconds')),
  )

describe('the chaos matrix: one process killed at one step of a turn', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('every cell names the test that proves it, or the plan row that will', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const here = yield* path.fromFileUrl(new URL('.', import.meta.url))
        const plan = yield* fs.readFileString(path.join(here, '..', '..', '..', 'plans', 'work', 'runtime-hardening.md'))
        const owned = [
          ...cells.map(cell => ({ label: `${cell.victim} killed at ${cell.step} (${cell.mode})`, owner: cell.owner })),
          ...slowCells.map(cell => ({ label: `a slow ${cell.read} read at ${cell.step}`, owner: cell.owner })),
        ]
        for (const cell of owned) {
          const [file, name] = cell.owner.split(': ')
          if (file?.includes('/') === true) {
            const source = yield* fs.readFileString(path.join(here, '..', '..', '..', file))
            assert.include(source, name ?? '', `${cell.label} names a test in ${file}`)
            continue
          }
          if (file === 'runtime-hardening.md') {
            assert.include(plan, `| ${name} `, `${cell.label} names a plan row that exists`)
            continue
          }
          const source = yield* fs.readFileString(path.join(here, `${file}.test.ts`))
          assert.include(source, name ?? '', `${cell.label} names a test in ${file}`)
        }
        const keys = cells.map(cell => `${cell.victim}/${cell.step}/${cell.mode}`)
        assert.strictEqual(new Set(keys).size, keys.length, 'one owner per cell')
      }),
    )
  })

  live('a CLI killed mid-turn: the run fails at once with what the CLI said, and its keeper leaves', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const host = yield* Host
      yield* session(
        { ...dirs, mode: 'hang', keepers: true },
        Effect.scoped(
          Effect.gen(function* () {
            const turn = yield* hangingTurn(dirs.home)
            // Mid-turn: after the CLI's first answer reached the thread.
            yield* messagesOf(turn.threadId).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => textOf(messages).includes('working') }),
              Effect.timeout('10 seconds'),
            )
            yield* host.signalGroup({ pid: turn.record.childPid ?? 0, signal: 'SIGKILL' })
            yield* Fiber.await(turn.drive)
            const run = yield* settledRun(turn.runId)
            assert.strictEqual(run.state, 'failed', run.reason ?? '')
            assert.strictEqual(countOf(textOf(yield* messagesOf(turn.threadId)), 'working'), 1, 'what the CLI said before it died is posted once')
            yield* gone(turn.record.pid)
          }),
        ),
      )
    }),
  )

  live('a keeper killed mid-turn while its server lives: the run settles, and its CLI does not outlive it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const host = yield* Host
      yield* session(
        { ...dirs, mode: 'hang', keepers: true },
        Effect.scoped(
          Effect.gen(function* () {
            const turn = yield* hangingTurn(dirs.home)
            yield* host.signal({ pid: turn.record.pid, signal: 'SIGKILL' })
            yield* gone(turn.record.pid)
            const run = yield* settledRun(turn.runId)
            assert.strictEqual(run.state, 'failed', run.reason ?? '')
            yield* gone(turn.record.childPid ?? 0)
          }),
        ),
      )
    }),
  )
})
