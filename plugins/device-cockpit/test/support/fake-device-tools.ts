import { Deferred, Duration, Effect, Ref, SubscriptionRef } from 'effect'
import { DeviceOperationFailed, DeviceToolInstallFailed } from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import { deviceToolFailure, deviceToolNames, deviceToolSpecs, missingDeviceToolProgresses } from '../../src/domain/device-tools.ts'
import type {
  DeviceToolCancelResult,
  DeviceToolFailureCode,
  DeviceToolInstallResult,
  DeviceToolName,
  DeviceToolPlan,
  DeviceToolProgresses,
} from '../../src/domain/device-tools.ts'
import type { DeviceToolsShape } from '../../src/server/device-tools.ts'

interface FakeInstallBehavior {
  readonly delayMs?: number
  readonly failure?: DeviceToolFailureCode | null
}

export interface FakeDeviceToolsShape extends DeviceToolsShape {
  readonly progress: Effect.Effect<DeviceToolProgresses>
  readonly setInstallBehavior: (behavior: FakeInstallBehavior) => Effect.Effect<void>
}

export interface FakeDeviceToolsOptions {
  readonly baseDir?: string
  readonly progress?: DeviceToolProgresses
  readonly onChange?: (progress: DeviceToolProgresses) => Effect.Effect<void>
}

export const makeFakeDeviceTools = (options: FakeDeviceToolsOptions = {}): Effect.Effect<FakeDeviceToolsShape> =>
  Effect.gen(function* () {
    const baseDir = options.baseDir ?? '/tmp/fake-device-cockpit/data'
    const progressRef = yield* SubscriptionRef.make<DeviceToolProgresses>(options.progress ?? missingDeviceToolProgresses)
    const behaviorRef = yield* Ref.make<FakeInstallBehavior>({ delayMs: 0, failure: null })
    const cancels = yield* Ref.make<ReadonlyMap<DeviceToolName, Deferred.Deferred<void>>>(new Map())

    const setProgress = (change: (progress: DeviceToolProgresses) => DeviceToolProgresses) =>
      Effect.gen(function* () {
        const next = yield* SubscriptionRef.updateAndGet(progressRef, change)
        if (options.onChange !== undefined) {
          yield* options.onChange(next)
        }

        return next
      })

    const destinationOf = (tool: DeviceToolName): string => `${baseDir}/tools/${deviceToolSpecs[tool].folder}`

    const plan: Effect.Effect<DeviceToolPlan, DeviceCockpitOperationError> = Effect.map(SubscriptionRef.get(progressRef), progress => ({
      tools: deviceToolNames.map(name => ({
        name,
        version: deviceToolSpecs[name].version,
        source: deviceToolSpecs[name].source,
        sizeBytes: deviceToolSpecs[name].sizeBytes,
        destination: destinationOf(name),
        installed: progress[name]._tag === 'installed',
      })),
    }))

    const install = (tool: DeviceToolName): Effect.Effect<DeviceToolInstallResult, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(progressRef)
        if (current[tool]._tag === 'installed') {
          return { tool, alreadyInstalled: true }
        }
        if (current[tool]._tag === 'installing') {
          return yield* Effect.fail(new DeviceOperationFailed({ message: `Installing ${tool} is already in progress.` }))
        }
        const signal = yield* Deferred.make<void>()
        yield* Ref.update(cancels, active => new Map(active).set(tool, signal))
        yield* setProgress(progress => ({
          ...progress,
          [tool]: { _tag: 'installing', step: `Installing ${tool}`, percent: 10 },
        }))
        return yield* Effect.gen(function* () {
          const behavior = yield* Ref.get(behaviorRef)
          const delay = behavior.delayMs ?? 0
          const outcome = yield* Effect.race(
            // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- virtual fake install delay, advanced by TestClock in tests
            Effect.sleep(Duration.millis(delay)).pipe(Effect.as('finished' as const)),
            Deferred.await(signal).pipe(Effect.as('cancelled' as const)),
          )
          if (outcome === 'cancelled') {
            const failure = deviceToolFailure(tool, 'cancelled')
            yield* setProgress(progress => ({ ...progress, [tool]: failure }))
            return yield* Effect.fail(new DeviceToolInstallFailed({ tool, code: 'cancelled', message: failure.message, hint: failure.hint }))
          }
          if (behavior.failure !== null && behavior.failure !== undefined) {
            const failure = deviceToolFailure(tool, behavior.failure)
            yield* setProgress(progress => ({ ...progress, [tool]: failure }))
            return yield* Effect.fail(new DeviceToolInstallFailed({ tool, code: behavior.failure, message: failure.message, hint: failure.hint }))
          }
          yield* setProgress(progress => ({ ...progress, [tool]: { _tag: 'installed' } }))

          return { tool, alreadyInstalled: false }
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Ref.update(cancels, active => {
                const next = new Map(active)
                next.delete(tool)
                return next
              })
              const progress = yield* SubscriptionRef.get(progressRef)
              if (progress[tool]._tag === 'installing') {
                const failure = deviceToolFailure(tool, 'cancelled')
                yield* setProgress(current => ({ ...current, [tool]: failure }))
              }
            }),
          ),
        )
      })

    const cancel = (tool: DeviceToolName): Effect.Effect<DeviceToolCancelResult, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const active = yield* Ref.get(cancels)
        const signal = active.get(tool)
        if (signal === undefined) {
          return { cancelled: false }
        }
        yield* Deferred.succeed(signal, undefined)

        return { cancelled: true }
      })

    const entryPath = (tool: DeviceToolName): Effect.Effect<string | null, DeviceCockpitOperationError> =>
      Effect.map(SubscriptionRef.get(progressRef), progress =>
        progress[tool]._tag === 'installed' ? `${destinationOf(tool)}/${deviceToolSpecs[tool].entry}` : null,
      )

    return {
      plan,
      install,
      cancel,
      changes: SubscriptionRef.changes(progressRef),
      entryPath,
      progress: SubscriptionRef.get(progressRef),
      setInstallBehavior: behavior => Ref.update(behaviorRef, previous => ({ ...previous, ...behavior })),
    }
  })
