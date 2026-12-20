import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path, Ref, Schedule } from 'effect'
import { triggersCreate, triggersDisable, triggersEnable, triggersList } from '../src/index.ts'
import { as, boot, type Recorded, scratch } from './harness.ts'

/**
 * An operation trigger taps its operation through a kernel refresh. Only an enabled one may: a disabled trigger in a project
 * file would otherwise rebuild every plugin at each boot of each command run in that project.
 */

const observing = (operation: string, enabled: boolean) => ({
  name: `after ${operation}`,
  source: { type: 'operation', config: { operation } },
  action: { _tag: 'Invoke' as const, operation: 'fixture.record', input: { note: 'again' } },
  enabled,
})

type Booted = Effect.Success<ReturnType<typeof boot>>

/** Whether the current generation taps `operationId` for the triggers (the observe step a refresh adds or drops). */
const tapped = (kernel: Booted, operationId: string) =>
  Effect.gen(function* () {
    const plan = yield* kernel.explain(yield* kernel.operation(operationId))

    return plan.steps.some(step => step.contribution === `triggers/watch-${operationId}`)
  })

/** Waits for the background refresh to swap in a generation where the tap is `wanted`. */
const untilTapped = (kernel: Booted, operationId: string, wanted: boolean) =>
  tapped(kernel, operationId).pipe(
    Effect.filterOrFail(now => now === wanted),
    Effect.retry(Schedule.spaced('20 millis')),
    Effect.timeout('5 seconds'),
  )

describe('which triggers observe their operation', () => {
  it.live('a disabled operation trigger in a project file costs no kernel refresh when a command boots', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const directory = path.join(dirs.dir, '.notrecode', 'triggers')
      yield* fs.makeDirectory(directory, { recursive: true })
      yield* fs.writeFileString(path.join(directory, 'observe.json'), JSON.stringify(observing('fixture.status', false)))
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db: dirs.db, calls, triggers: { project: Effect.succeed({ directory: dirs.dir, trusted: true }) } })
      const booted = (yield* kernel.generation).id
      yield* kernel.invoke(triggersList, {}).pipe(
        Effect.filterOrFail(listed => listed.some(trigger => trigger.origin === 'file')),
        Effect.retry(Schedule.spaced('20 millis')),
        Effect.timeout('5 seconds'),
      )
      // An enabled trigger's refresh queues behind any the file sync started, so once it lands every earlier one has.
      yield* as(kernel.invoke(triggersCreate, observing('fixture.record', true)))
      yield* untilTapped(kernel, 'fixture.record', true)

      assert.isFalse(yield* tapped(kernel, 'fixture.status'), 'the disabled file trigger taps nothing')
      assert.strictEqual((yield* kernel.generation).id, booted + 1, 'one refresh: the enabled trigger’s')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('enabling a trigger starts observing its operation and disabling it stops', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db: dirs.db, calls })
      const trigger = yield* as(kernel.invoke(triggersCreate, observing('fixture.status', false)))

      yield* as(kernel.invoke(triggersEnable, { id: trigger.id }))
      yield* untilTapped(kernel, 'fixture.status', true)
      yield* as(kernel.invoke(triggersDisable, { id: trigger.id }))
      yield* untilTapped(kernel, 'fixture.status', false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a trigger saved beside others describes only its own source, not every enabled one again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const checks = yield* Ref.make(0)
      const counter = definePlugin({
        id: 'fixture-check-count',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeEach({
            select: operation => operation.id === 'triggers.check',
            build: () => ({
              phase: 'around',
              name: 'count',
              wrap: next => input => {
                const result = next(input)

                return Effect.isEffect(result)
                  ? Effect.andThen(
                      Ref.update(checks, count => count + 1),
                      result,
                    )
                  : result
              },
            }),
          }),
        ]),
      })
      const kernel = yield* boot({ db: dirs.db, calls, plugins: [counter] })
      const every = (n: number) => ({
        name: `every ${n}`,
        source: { type: 'timer', config: { every: `${n + 1}h` } },
        action: { _tag: 'Invoke' as const, operation: 'fixture.record', input: { note: n } },
      })
      for (let n = 0; n < 5; n++) yield* as(kernel.invoke(triggersCreate, every(n)))
      yield* Ref.set(checks, 0)

      yield* as(kernel.invoke(triggersCreate, every(5)))
      assert.strictEqual(yield* Ref.get(checks), 1, 'the save checks its own source; the rewatch reuses every description it has')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
