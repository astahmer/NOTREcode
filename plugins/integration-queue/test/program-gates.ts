import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Scope } from 'effect'
import { type DetachedGates, LaneGate } from '../src/landing-lane.ts'

/** A gate as its program sees it: what the lane launched it with, and the only things a gate does for the lane to see. */
export interface ProgramGate {
  readonly token: string
  readonly branches: ReadonlyArray<string>
  /** The other lane's staged commit it was told to stand on. */
  readonly stackBase: string | undefined
  readonly print: (line: string) => Effect.Effect<void>
  readonly wait: (seconds: number) => Effect.Effect<void>
}

interface RunningGate {
  output: string
  code: number | undefined
  changed: Deferred.Deferred<void>
  fiber: Fiber.Fiber<number, unknown> | undefined
}

/**
 * Detached gates that run as Effect programs of this process instead of a lander's processes: each runs in the scope this
 * was made in, so it outlives the lane that launched it, and answers with its exit code. Over `IdleTime` a gate's ten
 * minutes cost nothing. `detached-gates.test.ts` holds it and the lander's scripts to one contract.
 */
export const programGates = Effect.fnUntraced(function* (program: (gate: ProgramGate) => Effect.Effect<number, unknown>) {
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Scope.Scope
  const gates = new Map<string, RunningGate>()
  const change = (gate: { changed: Deferred.Deferred<void> }) => {
    const { changed } = gate
    gate.changed = Deferred.makeUnsafe<void>()
    return Effect.asVoid(Deferred.succeed(changed, undefined))
  }

  const launch: DetachedGates['launch'] = (base, command) =>
    Effect.gen(function* () {
      const gate: RunningGate = { output: '', code: undefined, changed: Deferred.makeUnsafe<void>(), fiber: undefined }
      gates.set(base, gate)
      gate.fiber = yield* program({
        token: /(?:^| )LANDQ_TOKEN=(\S+)/u.exec(command)?.[1] ?? '',
        stackBase: /(?:^| )LAND_STACK_BASE=(\S+)/u.exec(command)?.[1],
        branches: (command.split(' gate ')[1] ?? '').split(' ').filter(branch => branch !== ''),
        print: line =>
          Effect.suspend(() => {
            gate.output += `${line}\n`
            return change(gate)
          }),
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the gate's own work: over IdleTime it takes no time
        wait: seconds => Effect.sleep(Duration.seconds(seconds)),
      }).pipe(
        Effect.onExit(exit =>
          Effect.suspend(() => {
            gate.code = Exit.isSuccess(exit) ? exit.value : 143
            return change(gate)
          }),
        ),
        // Started here, so a gate stopped right after its launch still ends with a code.
        Effect.forkIn(scope, { startImmediately: true }),
      )

      return 0
    })
  /** Whole or not at all: a lane that stops its follower still reads what the gate printed, as from the real one, which appends. */
  const save = (out: string, output: string) => Effect.uninterruptible(Effect.ignore(fs.writeFileString(out, output)))
  const follow: DetachedGates['follow'] = (base, out) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each round copies what the gate printed since the one before
      while (true) {
        const gate = gates.get(base)
        if (gate === undefined) return LaneGate.gone
        const { changed, code } = gate
        yield* save(out, gate.output)
        if (code !== undefined) return code
        yield* Deferred.await(changed)
      }
    })
  const stop: DetachedGates['stop'] = base =>
    Effect.gen(function* () {
      const fiber = gates.get(base)?.fiber
      if (fiber !== undefined) yield* Fiber.interrupt(fiber)

      return true
    })
  const clear: DetachedGates['clear'] = bases => Effect.sync(() => bases.forEach(base => gates.delete(base)))

  return {
    launch,
    follow,
    stop,
    clear,
    collect: (base, out) =>
      Effect.gen(function* () {
        const gate = gates.get(base)
        if (gate === undefined) return 1
        yield* save(out, gate.output)

        return 0
      }),
    probe: base =>
      Effect.sync(() => {
        const gate = gates.get(base)

        return gate === undefined ? 'gone' : gate.code === undefined ? 'running' : 'ended'
      }),
    stopAndClear: bases => Effect.andThen(Effect.forEach(bases, stop), Effect.as(clear(bases), true)),
  } satisfies DetachedGates
})
