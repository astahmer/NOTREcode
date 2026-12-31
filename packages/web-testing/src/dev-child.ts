import { Host, testOwnerEnv } from '@notrecode/host'
import { Effect, Option, Schedule, Schema } from 'effect'
import { ChildProcess } from 'effect/process'

/**
 * The one way a web test starts `apps/web/src/dev.ts`, and the one way it is ended.
 *
 * A failing or timed-out test is supposed to run the scope's finalizers, and a run killed outright (a lander timeout, the
 * OOM killer, a cancelled job) runs none at all — that is what `NOTRECODE_TEST_OWNER_PID` covers inside the dev entry. What
 * neither covers is the *shape* of the child: the dev entry runs Vite in its own process, and everything it starts lives
 * in its process group. So the child is spawned detached (its pid is its group id) and the scope's finalizer signals the
 * whole group — SIGTERM, then SIGKILL when the group is still there — and fails loudly when even that leaves it running.
 * Seven `apps/web/src/dev.ts --port 0` processes stayed under `~/wt/_lander` for three days that way (golden rule 13).
 */
export const devReady = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String, home: Schema.String }))

/** `true` while any member of the child's process group answers; the leader alone can exit and leave Vite behind. */
const groupAlive = (pid: number) => Effect.flatMap(Host, host => host.isGroupAlive(pid))

const untilGone = (pid: number, within: `${number} seconds`) =>
  groupAlive(pid).pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }),
    Effect.timeoutOption(within),
    Effect.map(Option.isSome),
  )

/**
 * Ends the process group `pid` leads, bounded: SIGTERM first so the entry closes its home and its Vite cache, SIGKILL
 * when the group is still there after five seconds. A group that survives both dies with the test rather than outliving
 * it, so the failure names the pid and how it got there.
 */
export const stopGroup = Effect.fn('dev child group stop')(function* (pid: number) {
  const host = yield* Host
  if (!(yield* host.isAlive(pid)) && !(yield* host.isGroupAlive(pid))) return
  yield* host.signalGroup({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
  if (yield* untilGone(pid, '5 seconds')) return
  yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
  if (yield* untilGone(pid, '5 seconds')) return
  return yield* Effect.die(
    new Error(
      `the dev server (pid ${pid}, group ${pid}) outlived its test: it was started by packages/web-testing/src/dev-child.ts, so check that nothing else on this machine claimed its group, then end it with \`kill -KILL -- -${pid}\``,
    ),
  )
})

interface DevChildOptions {
  readonly dev: string
  readonly cwd: string
  readonly home: string
  readonly args: ReadonlyArray<string>
  /** A test may unset inherited settings, but cannot remove or redirect the run's owner. */
  readonly env: Readonly<Record<string, string | undefined>>
}

export const devChildCommand = Effect.fnUntraced(function* (options: DevChildOptions) {
  return ChildProcess.make(process.execPath, [options.dev, '--port', '0', '--home', options.home, ...options.args], {
    cwd: options.cwd,
    env: { ...options.env, ...(yield* testOwnerEnv) },
    extendEnv: true,
    // Its own process group: the finalizer reaches Vite and anything else the entry leaves in it, not just the entry.
    detached: true,
    stdin: 'ignore',
  })
})

export const startDevChild = Effect.fn('dev child start')(function* (options: DevChildOptions) {
  const command = yield* devChildCommand(options)
  // An interruption between spawn and finalizer registration must not strand the detached group.
  const child = yield* Effect.acquireRelease(command, handle => stopGroup(Number(handle.pid)))

  return { child, pid: Number(child.pid) }
})
