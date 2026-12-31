import { contribute } from '@notrecode/kernel/contribution'
import { Participants, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  fleetAcquire,
  fleetAwaitWorker,
  fleetDrain,
  FleetFailure,
  fleetEnroll,
  fleetHosts,
  fleetHostSet,
  fleetRun,
  fleetWorkers,
  testsRun,
} from '@notrecode/fleet/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { StartedKind } from '@notrecode/runtime-contracts/started-kind'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { activity, runKind } from '@notrecode/runs/authoring'
import { runsCancel, runsStart } from '@notrecode/runs/contracts'
import { Clock, Duration, Effect, Option, Random, Redacted, Schema } from 'effect'
import {
  ComputeFailure,
  ComputeNotConfigured,
  ComputeProviderUnknown,
  ComputeSpec,
  computeAdapterCreate,
  computeAdapterDestroy,
  computeAdapterFork,
  computeAdapterForkBatch,
  computeAdapterProbe,
  computeAdapterStart,
  computeGet,
  computeList,
  computeProviders,
  computeProvision,
  computeFork,
  computeRelease,
  Created,
  type Machine,
  type OnDemandPolicy,
  operations,
} from './contracts.ts'
import type { LifecycleEvent } from './machine.ts'
import { computeExposures } from './exposures.ts'
import { makeStore } from './store.ts'

export interface ComputeOptions {
  /** A ready machine with no work for this long is released. Default 15 minutes; a spec's `idleTtlMs` wins. */
  readonly idleTtlMs?: number | undefined
  /** How often idle machines are looked for. Default 30 s. */
  readonly idleCheckMs?: number | undefined
  /** How long a started worker has to join the coordinator; also the enrollment token's lifetime. Default 2 minutes. */
  readonly enrollTimeoutMs?: number | undefined
  /** How long a release waits for the worker's outstanding work before it destroys the machine. Default 30 s. */
  readonly drainTimeoutMs?: number | undefined
  /** How often ready machines are health-probed. Default 30 s. */
  readonly healthCheckMs?: number | undefined
  /** Consecutive missed health probes before a machine is reported unhealthy. Default 2. */
  readonly healthMisses?: number | undefined
  /** `fleet.run --labels` provisioning. Default off. */
  readonly onDemand?: OnDemandPolicy | undefined
}

const provisionKind = 'compute.provision'

const ProvisionInput = Schema.Struct({
  machineId: Schema.String,
  provider: Schema.String,
  spec: ComputeSpec,
  /** Set for a fork: the machine it copies; `create` is then the adapter's `fork`. */
  from: Schema.optionalKey(Schema.Struct({ machineId: Schema.String, handle: Schema.String })),
})
const Joined = Schema.Struct({ workerId: Schema.String })

/** Who the idle reaper acts as: a service, so budgets and audits never mistake it for a person. */
const reaper = { participant: { id: 'compute:idle', kind: 'service' }, scope: {}, correlationId: 'compute:idle' } as const

/** Who the health probe acts as. */
const prober = { participant: { id: 'compute:health', kind: 'service' }, scope: {}, correlationId: 'compute:health' } as const

const describe = (error: unknown) =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : String(error)

/**
 * On-demand workers: a `ComputeProvider` contract (`compute.adapter.*`, one impl per provider plugin), a durable
 * provisioning run per machine (create → start the worker with a one-time token → wait for it to join), an XState
 * lifecycle persisted per machine, idle-TTL release, cost recorded through `usage.record` so budgets count it, and the
 * `fleet.acquire` seam that lets `fleet.run --labels` provision a matching worker when the policy allows it.
 */
export const computePlugin = (options: ComputeOptions = {}) =>
  definePlugin({
    id: 'compute',
    version: '1.0.0',
    operations,
    setup: Effect.gen(function* () {
      const store = yield* makeStore
      const idleTtlMs = options.idleTtlMs ?? 15 * 60_000
      const idleCheckMs = options.idleCheckMs ?? 30_000
      const enrollTimeoutMs = options.enrollTimeoutMs ?? 120_000
      const drainTimeoutMs = options.drainTimeoutMs ?? 30_000
      const healthCheckMs = options.healthCheckMs ?? 30_000
      const healthMisses = options.healthMisses ?? 2
      const onDemand = options.onDemand

      const step = (machineId: string, event: LifecycleEvent) => Effect.flatMap(Clock.currentTimeMillis, at => store.step(machineId, event, at))
      const machineOf = (machineId: string) => Effect.flatMap(Clock.currentTimeMillis, now => store.get(machineId, now))

      /** Records a settled machine's cost once, so budgets count spawned capacity like model spend. */
      const settleCost = (machineId: string) =>
        Effect.gen(function* () {
          const stored = yield* machineOf(machineId)
          if (stored.costRecorded || stored.machine.releasedAt === null) return
          const kernel = yield* Kernel
          if (Option.isSome(yield* Effect.option(kernel.operation(usageRecord.id))))
            yield* kernel.invoke(usageRecord, {
              provider: 'compute',
              model: stored.machine.provider,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              cacheWriteTokens: 0,
              costMicros: stored.machine.costMicros,
              measured: false,
            })
          yield* store.markCostRecorded(machineId)
          yield* Effect.annotateCurrentSpan({ machineId, costMicros: stored.machine.costMicros })
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`compute did not record the cost of ${machineId}; usage.report misses it`, cause)))

      /**
       * Destroys the provider's side of a machine. A refusal keeps the machine draining with the provider's answer as its
       * reason: the receipt stays open (no `released_at`, no settled cost), so `compute.release` or the next boot retries
       * the same teardown instead of writing off a machine that may still be running.
       */
      const destroyResource = (machineId: string, provider: string, handle: string | null) =>
        invoke(computeAdapterDestroy, { provider, machineId, handle }).pipe(
          Effect.tapError(error => Effect.ignore(step(machineId, { type: 'destroyFailed', reason: `destroy failed: ${describe(error)}` }))),
          Effect.mapError(
            error =>
              new ComputeFailure({
                message: `could not destroy ${machineId}: ${describe(error)}`,
                hint: `The machine stays draining and its cost is not settled: run \`notre compute release ${machineId} --confirm\` again once ${provider} answers, or remove it by hand on the ${provider} side (its handle is in compute.get).`,
              }),
          ),
        )

      /** A confirmed destroy ends the machine once (`released`) and settles its cost once. */
      const destroy = (machineId: string, provider: string, handle: string | null) =>
        Effect.andThen(destroyResource(machineId, provider, handle), Effect.andThen(step(machineId, { type: 'destroyed' }), settleCost(machineId)))

      /** Starts the worker with a fresh one-time token unless it is already connected (a resume after the worker joined). */
      const enroll = (input: typeof ProvisionInput.Type, handle: string) =>
        Effect.gen(function* () {
          const connected = yield* invoke(fleetWorkers, {})
          if (!connected.some(worker => worker.id === input.machineId)) {
            const enrollment = yield* invoke(fleetEnroll, { ttlMs: enrollTimeoutMs, workerId: input.machineId })
            yield* invoke(computeAdapterStart, {
              provider: input.provider,
              machineId: input.machineId,
              handle,
              spec: input.spec,
              coordinatorUrl: enrollment.url,
              token: Redacted.make(enrollment.token, { label: 'enrollment token' }),
            })
          }
          const worker = yield* invoke(fleetAwaitWorker, { workerId: input.machineId, timeoutMs: enrollTimeoutMs })

          return { workerId: worker.id }
        })

      /**
       * Records why provisioning failed. A failure with no machine yet has nothing to undo and is terminal; one after the
       * create keeps the record live (`draining`), so the saga's destroy can end it — and a refused destroy stays
       * retryable instead of writing the machine off while the provider may still be billing for it.
       */
      const recordProvisionFailure = (machineId: string, created: boolean, error: unknown) =>
        Effect.ignore(step(machineId, created ? { type: 'drain', reason: describe(error) } : { type: 'fail', reason: describe(error) }))

      const provisionBody = (input: typeof ProvisionInput.Type) => {
        // Set once the adapter answered: from then on a failure has a resource to undo.
        let createdHandle: string | null = null
        return Effect.gen(function* () {
          yield* step(input.machineId, { type: 'boot' })
          const from = input.from
          const createOrFork =
            from === undefined
              ? invoke(computeAdapterCreate, { provider: input.provider, machineId: input.machineId, spec: input.spec })
              : invoke(computeAdapterFork, { provider: input.provider, machineId: input.machineId, from, spec: input.spec })
          const created = yield* activity('create', createOrFork, {
            output: Created,
            // The saga undo of a failed or cancelled provisioning: the machine must not outlive the run, and its record
            // stays live until the provider confirms the destroy.
            compensate: result =>
              Effect.gen(function* () {
                const before = yield* Effect.flatMap(Clock.currentTimeMillis, now => store.find(input.machineId, now))
                // A failed provisioning already drained the machine and kept the reason; the undo of a live machine did not.
                const failure = Option.flatMap(before, stored =>
                  stored.machine.state === 'draining' && stored.machine.reason !== null ? Option.some(stored.machine.reason) : Option.none(),
                )
                if (Option.isNone(failure)) {
                  yield* step(input.machineId, { type: 'drain', reason: 'provisioning did not finish' })
                  yield* destroy(input.machineId, input.provider, result.handle)
                  return
                }
                yield* destroyResource(input.machineId, input.provider, result.handle)
                yield* step(input.machineId, { type: 'fail', reason: failure.value })
                yield* settleCost(input.machineId)
              }),
          })
          createdHandle = created.handle
          if (created.isolation !== undefined) yield* store.setIsolation(input.machineId, created.isolation)
          yield* step(input.machineId, { type: 'booted', handle: created.handle })
          const joined = yield* activity('enroll', enroll(input, created.handle), { output: Joined })
          yield* step(input.machineId, { type: 'joined', workerId: joined.workerId })

          return { machineId: input.machineId, workerId: joined.workerId }
        }).pipe(
          Effect.tapError(error =>
            typeof error === 'object' &&
            error !== null &&
            '_tag' in error &&
            (error._tag === 'ComputeFailure' || error._tag === 'ComputeNotConfigured' || error._tag === 'FleetFailure')
              ? recordProvisionFailure(input.machineId, createdHandle !== null, error)
              : Effect.void,
          ),
          Effect.withSpan('compute provision', { attributes: { machineId: input.machineId, provider: input.provider } }),
        )
      }

      /** Records the machine, runs its durable provisioning to the end, and answers it ready or fails with the reason. */
      const runProvisioning = Effect.fn('compute provisioning')(function* (input: {
        readonly machineId: string
        readonly provider: string
        readonly spec: ComputeSpec
        readonly costMicrosPerHour: number
        readonly from?: { readonly machineId: string; readonly handle: string } | undefined
      }) {
        const machineId = input.machineId
        const spec = input.spec
        const runId = `compute-provision-${machineId}`
        yield* store.insert({
          id: machineId,
          provider: input.provider,
          spec,
          at: yield* Clock.currentTimeMillis,
          idleTtlMs: spec.idleTtlMs ?? idleTtlMs,
          costMicrosPerHour: input.costMicrosPerHour,
          forkedFrom: input.from?.machineId,
        })
        yield* store.setRun(machineId, runId)
        yield* Effect.annotateCurrentSpan({ machineId, provider: input.provider, forkedFrom: input.from?.machineId ?? '' })
        const run = yield* invoke(runsStart, {
          kind: provisionKind,
          input: { machineId, provider: input.provider, spec, ...(input.from === undefined ? {} : { from: input.from }) },
          runId,
        }).pipe(
          StartedKind.startedBy(computeProvision.id),
          Effect.mapError(
            error =>
              new ComputeFailure({
                message: `provisioning run for ${machineId} failed to start: ${describe(error)}`,
                hint: 'Check that the runs plugin is enabled (notre plugins list) and its database is writable, then retry.',
              }),
          ),
        )
        const machine = (yield* machineOf(machineId)).machine
        if (machine.state === 'ready') return machine
        return yield* new ComputeFailure({
          message: `machine ${machineId} is ${machine.state}: ${machine.reason ?? run.reason ?? 'provisioning did not finish'}`,
          hint: `\`notre runs timeline ${runId}\` shows the failing step; fix the provider (notre compute providers) and provision again. A failed machine was cleaned up.`,
        })
      })

      const provision = Effect.fn('compute provision-request')(function* (input: typeof computeProvision.input.Type) {
        const providers = yield* invoke(computeProviders, {})
        const info = providers.find(candidate => candidate.provider === input.provider)
        if (info === undefined) return yield* new ComputeProviderUnknown({ provider: input.provider, known: providers.map(candidate => candidate.provider) })
        if (!info.configured)
          return yield* new ComputeNotConfigured({
            provider: info.provider,
            message: `${info.provider} is not configured`,
            hint: info.hint ?? `Configure the ${info.provider} adapter (notre config edit), then retry.`,
          })
        const machineId = input.machineId ?? `${info.provider}-${(yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, '0')}`
        return yield* runProvisioning({ machineId, provider: info.provider, spec: input.spec ?? {}, costMicrosPerHour: info.costMicrosPerHour })
      })

      /** Copies a ready machine `count` times; each copy is its own durable provisioning run (fork → enroll), concurrently. */
      const fork = Effect.fn('compute fork')(function* (input: typeof computeFork.input.Type) {
        const parent = yield* machineOf(input.machineId)
        if (parent.machine.state !== 'ready' || parent.handle === null)
          return yield* new ComputeFailure({
            message: `machine ${input.machineId} is ${parent.machine.state}, not ready`,
            hint: 'Fork a ready machine (notre compute list --states ready), or provision one first.',
          })
        const handle = parent.handle
        const info = (yield* invoke(computeProviders, {})).find(candidate => candidate.provider === parent.machine.provider)
        if (info === undefined || !(info.capabilities ?? []).includes('fork'))
          return yield* new ComputeNotConfigured({
            provider: parent.machine.provider,
            message: `${parent.machine.provider} cannot fork machines`,
            hint: 'Fork needs a provider with the fork capability (`notre compute providers`), such as microvm on a smolvm or microsandbox machine.',
          })
        const suffix = (yield* Random.nextIntBetween(0, 0xfff)).toString(16).padStart(3, '0')
        const count = input.count ?? 1
        yield* Effect.annotateCurrentSpan({ machineId: input.machineId, count })
        // `<base>-<index>`: the shape engines name batch children with, so a batch fork lands on these ids.
        const machineIds = Array.from({ length: count }, (_, index) => `${input.machineId.slice(0, 48)}-f${suffix}-${index}`)
        const from = { machineId: input.machineId, handle }
        if (count > 1 && (info.capabilities ?? []).includes('fork-batch'))
          yield* invoke(computeAdapterForkBatch, { provider: parent.machine.provider, from, machineIds, spec: parent.machine.spec }).pipe(
            Effect.catchCause(cause => Effect.logWarning(`compute could not batch-fork ${input.machineId}; forking each copy on its own`, cause)),
          )
        return yield* Effect.forEach(
          machineIds,
          machineId =>
            runProvisioning({
              machineId,
              provider: parent.machine.provider,
              spec: parent.machine.spec,
              costMicrosPerHour: parent.machine.costMicrosPerHour,
              from,
            }),
          { concurrency: 4 },
        )
      })

      const release = Effect.fn('compute release')(function* (input: { readonly machineId: string; readonly reason: string }) {
        const stored = yield* machineOf(input.machineId)
        const machine = stored.machine
        yield* Effect.annotateCurrentSpan({ machineId: machine.id, provider: machine.provider, from: machine.state })
        if (machine.state === 'released' || machine.state === 'failed') return machine
        yield* step(machine.id, { type: 'drain', reason: input.reason })
        if (machine.state === 'ready' && machine.workerId !== null)
          yield* invoke(fleetDrain, { workerId: machine.workerId, timeoutMs: drainTimeoutMs, confirm: true }).pipe(
            Effect.ignore({ log: 'Warn', message: `compute could not drain the worker of ${machine.id}; the release destroys it anyway` }),
          )
        yield* destroy(machine.id, machine.provider, (yield* machineOf(machine.id)).handle)
        // After the destroy: cancelling a run nobody drives settles it at once, and its undo would read this release's
        // drain as a failed provisioning and end the machine failed instead of released.
        if (machine.state !== 'ready' && machine.state !== 'draining' && machine.runId !== null)
          yield* invoke(runsCancel, { runId: machine.runId, reason: input.reason }).pipe(
            Effect.ignore({ log: 'Warn', message: `compute could not stop run ${machine.runId} of ${machine.id}; its machine is already destroyed` }),
          )

        return (yield* machineOf(machine.id)).machine
      })

      /** Releases every ready or unhealthy machine idle past its TTL; a machine with outstanding work is never idle. */
      const reapIdle = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const ready = yield* store.list({ states: ['ready', 'unhealthy'] }, now)
        if (ready.length === 0) return
        const busy = new Map((yield* invoke(fleetWorkers, {})).map(worker => [worker.id, worker.outstanding]))
        yield* Effect.forEach(
          ready
            .map(entry => entry.machine)
            .filter(machine => (busy.get(machine.workerId ?? '') ?? 0) === 0 && now - (machine.lastUsedAt ?? machine.createdAt) >= machine.idleTtlMs),
          (machine: Machine) =>
            invoke(computeRelease, {
              machineId: machine.id,
              confirm: true,
              reason: `idle for ${now - (machine.lastUsedAt ?? machine.createdAt)} ms (TTL ${machine.idleTtlMs} ms)`,
            }).pipe(
              Effect.catchCause(cause =>
                Effect.logWarning(`compute could not release idle machine ${machine.id}; release it with notre compute release`, cause),
              ),
            ),
          { discard: true },
        )
      })

      /** Consecutive health-probe misses per machine, and the workers this probe paused in the fleet. */
      const missesByMachine = new Map<string, number>()
      const pausedByProbe = new Set<string>()

      /** Keeps new fleet work off an unhealthy worker, unless a person already paused its host. */
      const pauseWorker = (workerId: string | null) =>
        Effect.gen(function* () {
          if (workerId === null) return
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation(fleetHostSet.id)))) return
          const hosts = yield* Effect.option(kernel.invoke(fleetHosts, {}))
          if (Option.isNone(hosts)) return
          if (hosts.value.hosts.find(host => host.id === workerId)?.paused === true) return
          yield* Effect.ignore(kernel.invoke(fleetHostSet, { host: workerId, pauseMinutes: 0 }))
          pausedByProbe.add(workerId)
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`compute could not pause ${workerId ?? 'a machine'} in the fleet; it may still take work`, cause)))

      /** Lets a worker this probe paused take new work again once its machine answers. */
      const resumeWorker = (workerId: string | null) =>
        Effect.gen(function* () {
          if (workerId === null || !pausedByProbe.delete(workerId)) return
          const kernel = yield* Kernel
          yield* Effect.ignore(kernel.invoke(fleetHostSet, { host: workerId, resume: true }))
        }).pipe(
          Effect.catchCause(cause =>
            Effect.logWarning(`compute could not resume ${workerId ?? 'a machine'} in the fleet; it takes no new work until resumed by hand`, cause),
          ),
        )

      /**
       * Probes every ready or unhealthy machine whose provider answers probes: N missed probes mark it unhealthy and
       * pause its fleet host so no new work lands on it; an answer brings it back to ready and resumes the host.
       */
      const probeHealth = Effect.gen(function* () {
        const entries = yield* store.list({ states: ['ready', 'unhealthy'] }, yield* Clock.currentTimeMillis)
        if (entries.length === 0) return
        const probeable = new Set((yield* invoke(computeProviders, {})).filter(info => (info.capabilities ?? []).includes('probe')).map(info => info.provider))
        yield* Effect.forEach(
          entries.filter(entry => probeable.has(entry.machine.provider) && entry.handle !== null),
          stored =>
            Effect.gen(function* () {
              const machine = stored.machine
              const handle = stored.handle
              if (handle === null) return
              const answered = yield* invoke(computeAdapterProbe, { provider: machine.provider, machineId: machine.id, handle }).pipe(
                Effect.timeout(Duration.millis(healthCheckMs)),
                Effect.match({ onSuccess: () => true, onFailure: () => false }),
              )
              if (!answered) {
                const misses = (missesByMachine.get(machine.id) ?? 0) + 1
                missesByMachine.set(machine.id, misses)
                if (machine.state === 'ready' && misses >= healthMisses) {
                  yield* step(machine.id, { type: 'unhealthy', reason: `health probe missed ${misses} times in a row` })
                  yield* pauseWorker(machine.workerId)
                  yield* Effect.logWarning(`compute marked ${machine.id} unhealthy after ${misses} missed health probes`)
                }
                return
              }
              missesByMachine.delete(machine.id)
              if (machine.state !== 'unhealthy') return
              yield* step(machine.id, { type: 'healthy' })
              yield* resumeWorker(machine.workerId)
            }),
          { discard: true },
        )
      }).pipe(Effect.withSpan('compute health probe'))

      /** A crash between drain and destroy leaves a machine draining: finish it once the kernel is live. */
      const finishDraining = Effect.gen(function* () {
        const draining = yield* store.list({ states: ['draining'] }, yield* Clock.currentTimeMillis)
        yield* Effect.forEach(
          draining,
          entry =>
            release({ machineId: entry.machine.id, reason: entry.machine.reason ?? 'release resumed after a restart' }).pipe(
              Effect.ignore({ log: 'Warn', message: `compute could not finish releasing ${entry.machine.id}; release it with notre compute release` }),
            ),
          {
            discard: true,
          },
        )
      })

      const handle = yield* KernelHandle
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel =>
          Effect.provideService(
            Effect.andThen(finishDraining, reapIdle.pipe(repeatWhileCurrent(handle, Duration.millis(idleCheckMs), { waitFirst: true }))),
            Kernel,
            kernel,
          ),
        ).pipe(
          withInvocation(reaper),
          Effect.catchCause(cause => Effect.logWarning('the compute idle reaper stopped; idle machines stay up until released or a restart', cause)),
        ),
      )
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel =>
          Effect.provideService(probeHealth.pipe(repeatWhileCurrent(handle, Duration.millis(healthCheckMs), { waitFirst: true })), Kernel, kernel),
        ).pipe(
          withInvocation(prober),
          Effect.catchCause(cause => Effect.logWarning('the compute health probe stopped; machines stay ready without a check', cause)),
        ),
      )

      const touch = (ranOn: ReadonlyArray<string>) =>
        Effect.flatMap(Clock.currentTimeMillis, at => Effect.forEach(new Set(ranOn), workerId => store.touch(workerId, at), { discard: true })).pipe(
          Effect.ignore,
        )

      const acquire = (input: typeof fleetAcquire.input.Type) =>
        Effect.gen(function* () {
          if (onDemand === undefined || !onDemand.enabled)
            return { workerId: null, summary: 'on-demand provisioning is off (set compute.onDemand.enabled to provision a matching worker)' }
          const labels = [...new Set([...(onDemand.spec?.labels ?? []), ...input.labels])]
          const machine = yield* Participants.asPartOf('compute')(
            invoke(computeProvision, { provider: onDemand.provider, spec: { ...onDemand.spec, labels } }),
          ).pipe(
            Effect.mapError(
              error =>
                new FleetFailure({
                  message: `on-demand provisioning failed: ${describe(error)}`,
                  hint:
                    'hint' in error && typeof error.hint === 'string'
                      ? error.hint
                      : 'Check `notre compute providers` and the on-demand policy (compute.onDemand).',
                }),
            ),
          )

          return { workerId: machine.workerId, summary: `provisioned ${machine.id} on ${machine.provider} (released after ${machine.idleTtlMs} ms idle)` }
        })

      return [
        contribute(computeProviders).impl({ name: 'registry', run: () => Effect.succeed([]) }),
        contribute(computeProvision).impl({ name: 'store', run: provision }),
        contribute(computeList).impl({
          name: 'store',
          run: input => Effect.flatMap(Clock.currentTimeMillis, now => Effect.map(store.list(input, now), rows => rows.map(row => row.machine))),
        }),
        contribute(computeGet).impl({ name: 'store', run: input => Effect.map(machineOf(input.machineId), stored => stored.machine) }),
        contribute(computeFork).impl({ name: 'store', run: fork }),
        contribute(computeRelease).impl({
          name: 'store',
          run: input => release({ machineId: input.machineId, reason: input.reason ?? 'released on request' }),
        }),
        // Contributions to other plugins' operations (runs, fleet, mcp) apply only while those are loaded, so compute
        // boots on its own: listing providers works, and provisioning says what is missing.
        ...[
          ...runKind({
            kind: provisionKind,
            description: 'Provisions one compute machine: create it, start its fleet worker with a one-time token, wait until it joined.',
            // A failed provisioning is never retried in place (provision again instead), so its machine is destroyed too.
            compensateOn: ['failed', 'cancelled'],
            // The operation a user calls to provision; `runs.start` is in `@default`, so the check keeps a paired device
            // from creating (and paying for) a machine here.
            startOperation: computeProvision.id,
            input: ProvisionInput,
            output: Schema.Struct({ machineId: Schema.String, workerId: Schema.String }),
            run: provisionBody,
          }),
          contribute(fleetAcquire).impl({ name: 'compute', run: acquire }),
          contribute(fleetRun).observe({
            name: 'idle-clock',
            tap: event => (event._tag === 'Succeeded' ? touch([event.output.result.ranOn]) : Effect.void),
          }),
          contribute(testsRun).observe({
            name: 'idle-clock',
            tap: event => (event._tag === 'Succeeded' ? touch(event.output.results.map(result => result.ranOn)) : Effect.void),
          }),
          // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
          exposeTools({ name: 'compute', entries: computeExposures }),
        ].map(whenLoaded),
      ]
    }),
  })
