import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Toolchain } from '@notrecode/toolchain/toolchain'
import { Deferred, Duration, Effect, FileSystem, Option, Queue, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import { type HostToolsPlan, HostToolsUpdate, type HostToolsWaiting, type ToolsUpdateOutput, type ToolUpdateStep } from './contracts.ts'
import type { Coordinator } from './coordinator.ts'
import type { HostToolChecks } from './host-tool-checks.ts'
import { HostTools } from './host-tools.ts'
import { makeStagedFile } from './staged-file.ts'

/**
 * Raises the tools of fleet machines after a person approved the exact steps: one machine at a time, one tool at a time,
 * and "done" only for a version read again afterwards. An approved update goes on without the page that asked for it, and
 * across a restart of this server: what waited waits again, what ran is read again before anything is said about it.
 */

const UpdatesFile = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), updates: Schema.Array(HostToolsUpdate) }))
const encodeUpdatesFile = Schema.encodeSync(UpdatesFile)
const decodeUpdatesFile = Schema.decodeUnknownOption(UpdatesFile)

/** A plan is made from tools read within this long; older ones are read again before it is shown. */
const planReadingMs = 60_000
/** Longer than the slowest step may take, so the hold on new work never ends under a running one. */
const holdMs = 40 * 60_000
const holdRenewMs = 35 * 60_000

const isLive = (update: HostToolsUpdate) => update.state === 'waiting' || update.state === 'running'

/** Why a machine's turn is not now, as the end of a sentence. */
const reasons = {
  offline: 'it is offline',
  tests: 'a test run uses it',
  landing: 'a landing runs on it',
  update: 'an update of its tools still runs on it',
  'fleet-work': 'it runs fleet work',
  hours: 'it is outside its allowed hours',
  paused: 'it is paused',
  outdated: 'its NOTREcode is too old to update tools. Run notre update there, then start its worker again',
  failed: 'it did not answer',
} satisfies Record<HostToolsWaiting['cause'], string>

const sentenceOf = (reason: string) => `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** Whether the version that answers is what the step was approved for. A newer one counts, except where both machines must match. */
const reached = (step: Pick<ToolUpdateStep, 'tool' | 'to'>, found: string | null) =>
  found !== null && step.to !== null && (found === step.to || (!HostTools.mustMatch(step.tool) && Toolchain.compareVersions(found, step.to) > 0))

const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

interface Machine {
  readonly id: string
  readonly name: string
}

const make = Effect.fn('fleet tool updates')(function* (options: {
  readonly file: string | undefined
  readonly coordinator: {
    readonly hosts: Pick<Coordinator['hosts'], 'hold' | 'list'>
    readonly updateTool: Coordinator['updateTool']
  }
  readonly checks: Effect.Success<ReturnType<typeof HostToolChecks.make>>
  readonly hereName: string
  /** How often a machine that waits is asked whether it is free. */
  readonly pollMs: number
}) {
  const fs = yield* FileSystem.FileSystem
  const digest = yield* Digest.Digest
  const { checks, coordinator, file } = options
  const updates = new Map<string, HostToolsUpdate>()
  const loaded = yield* Deferred.make<void>()
  const poke = yield* Queue.sliding<void>(1)
  const write = file === undefined ? undefined : yield* makeStagedFile({ file })
  const keep = Effect.suspend(() =>
    write === undefined
      ? Effect.void
      : write(encodeUpdatesFile({ version: 1, updates: [...updates.values()] })).pipe(
          Effect.catch(error => Effect.logWarning(`fleet: could not write the tool updates to ${file} (${error.reason._tag}); a restart forgets them`)),
        ),
  )

  const change = (id: string, next: Partial<HostToolsUpdate>) =>
    Effect.suspend(() => {
      const current = updates.get(id)
      if (current === undefined) return Effect.void
      updates.set(id, { ...current, ...next })
      return keep
    })
  const changeStep = (id: string, tool: string, next: Partial<ToolUpdateStep>) =>
    Effect.suspend(() => change(id, { steps: (updates.get(id)?.steps ?? []).map(step => (step.tool === tool ? { ...step, ...next } : step)) }))
  /** Ends an update: what it did not reach was not run, and the machine takes new work again. */
  const end = (id: string, state: 'done' | 'failed' | 'stopped' | 'skipped', sentence: string | null) =>
    Effect.suspend(() =>
      change(id, {
        state,
        sentence,
        stopping: false,
        endedAt: WallClock.currentTimeMillis(),
        steps: (updates.get(id)?.steps ?? []).map(step => (step.state === 'waiting' ? { ...step, state: 'not-run' } : step)),
      }),
    ).pipe(Effect.andThen(coordinator.hosts.hold(id, null)))

  const hold = Effect.fnUntraced(function* (id: string) {
    const now = WallClock.currentTimeMillis()
    const held = (yield* coordinator.hosts.list).find(record => record.id === id)?.updatingUntil ?? null
    if (held === null || held - now < holdRenewMs) yield* coordinator.hosts.hold(id, now + holdMs)
  })

  const load = Effect.gen(function* () {
    if (file !== undefined) {
      const kept = Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decodeUpdatesFile)
      for (const update of Option.match(kept, { onNone: () => [], onSome: ({ updates: each }) => each }))
        updates.set(update.host, {
          ...update,
          // The step that ran when the server went away may have ended either way: it is read again before it is judged.
          steps: update.steps.map(step => (step.state === 'running' ? { ...step, state: 'unknown' } : step)),
        })
    }
    for (const record of yield* coordinator.hosts.list) {
      const update = updates.get(record.id)
      if (record.updatingUntil !== null && (update === undefined || !isLive(update))) yield* coordinator.hosts.hold(record.id, null)
    }
    yield* Deferred.succeed(loaded, undefined)
  })

  /** Runs the approved steps of a machine that was just read, from the first that has not ended. */
  const runSteps = Effect.fn('fleet tool update machine')(function* (id: string) {
    yield* Effect.annotateCurrentSpan({ host: id })
    yield* change(id, { state: 'running', sentence: null })
    for (const { tool } of updates.get(id)?.steps ?? []) {
      const update = updates.get(id)
      const step = update?.steps.find(each => each.tool === tool)
      if (update === undefined || step === undefined) return
      if (step.state === 'done') continue
      const known = yield* checks.known(id)
      const version = known?.tools.find(each => each.tool === tool)?.version ?? null
      if (reached(step, version)) {
        yield* changeStep(id, tool, { state: 'done', found: version, problem: null })
        continue
      }
      const failed = (problem: string, found: string | null) =>
        Effect.andThen(changeStep(id, tool, { state: 'failed', found, problem }), end(id, 'failed', null))
      if (step.state === 'unknown') return yield* failed(`It was interrupted, and ${tool} answers ${version ?? 'nothing'} now.`, version)
      if (update.stopping) return yield* end(id, 'stopped', 'Stopped before the next tool.')
      const offered = known?.steps.find(each => each.tool === tool)
      if (offered?.by !== 'notrecode' || offered.command !== step.command || offered.to !== step.to)
        return yield* failed('What it would do changed since you approved it. Ask again to see the new steps.', version)
      const free = known?.freeDiskBytes ?? null
      if (free !== null && free < offered.needsBytes)
        return yield* failed(`${gigabytes(free)} are free and this step needs ${gigabytes(offered.needsBytes)}. Free space there, then ask again.`, version)

      yield* hold(id)
      yield* changeStep(id, tool, { state: 'running' })
      const here = yield* checks.hereVersions
      const asked = yield* coordinator.updateTool({ workerId: id, ask: { tool, command: step.command, here } }).pipe(Effect.result)
      if (asked._tag === 'Failure')
        return yield* changeStep(id, tool, { state: 'unknown', problem: 'The connection was lost while it ran. It is read again once the machine is back.' })
      const answer = asked.success
      // Work took the machine between the look and the step: its turn comes again, and nothing was started.
      if (!answer.ran) {
        yield* changeStep(id, tool, { state: 'waiting' })
        return yield* change(id, { state: 'waiting', sentence: answer.problem })
      }
      const found = answer.reading?.version ?? null
      if (answer.problem !== null) return yield* failed(answer.problem, found)
      if (!reached(step, found)) return yield* failed(`The step ended without an error, but ${tool} answers ${found ?? 'nothing'}.`, found)
      yield* changeStep(id, tool, { state: 'done', found })
    }
    yield* end(id, 'done', null)
  })

  /** One look at one machine whose update has not ended: its steps when it is free, the reason when it is not. */
  const advance = Effect.fnUntraced(function* (id: string) {
    const asked = updates.get(id)
    if (asked === undefined || !isLive(asked)) return
    if (asked.stopping) return yield* end(id, 'stopped', 'Stopped before the next tool.')
    yield* hold(id)
    const why = yield* checks.check(id, 'person')
    const update = updates.get(id)
    // Cancelled during the look.
    if (update === undefined || !isLive(update)) return yield* coordinator.hosts.hold(id, null)
    if (why === undefined) {
      yield* runSteps(id)
      const after = updates.get(id)
      if (after?.endedAt != null && after.steps.some(step => step.state !== 'not-run')) yield* checks.check(id, 'person')
      return
    }
    if (update.steps.some(step => step.state === 'unknown')) return
    if (update.group !== null) {
      const begun = update.steps.some(step => step.state === 'done')
      return yield* end(id, begun ? 'stopped' : 'skipped', `${begun ? 'Stopped' : 'Skipped'}: ${reasons[why.cause]}.`)
    }
    if (why.cause === 'outdated') return yield* end(id, 'failed', sentenceOf(reasons.outdated))
    const sentence = `Waits: ${reasons[why.cause]}.`
    if (update.state !== 'waiting' || update.sentence !== sentence) yield* change(id, { state: 'waiting', sentence })
  })

  const pass = Effect.gen(function* () {
    for (const { host } of [...updates.values()].filter(isLive).sort((left, right) => left.askedAt - right.askedAt)) yield* advance(host)
  })
  /** Nothing is asked of any machine while no update waits or runs. */
  const next = Effect.suspend(() => {
    const poked = Queue.take(poke)
    return [...updates.values()].some(isLive) ? Effect.raceFirst(poked, Effect.sleep(Duration.millis(options.pollMs))) : poked
  })

  const planOf = Effect.fnUntraced(function* (machine: Machine, reread: boolean) {
    const read = yield* checks.known(machine.id)
    const running = updates.get(machine.id)
    const live = running !== undefined && isLive(running)
    const stale = read === undefined || WallClock.currentTimeMillis() - read.at > planReadingMs
    const why = reread && stale && !live ? yield* checks.check(machine.id, 'person') : yield* checks.refusal(machine.id)
    const known = yield* checks.known(machine.id)
    const steps = (known?.steps ?? []).map(step => ({
      ...step,
      from: known?.tools.find(each => each.tool === step.tool)?.version ?? null,
      rule: HostTools.ruleOf({ tool: step.tool, hereName: options.hereName }),
    }))
    const needed = Math.max(0, ...steps.filter(step => step.by === 'notrecode').map(step => step.needsBytes))
    const free = known?.freeDiskBytes ?? null
    const blocked = () => {
      if (live) return 'An update of its tools already waits or runs.'
      if (why?.cause === 'offline' || why?.cause === 'outdated') return sentenceOf(reasons[why.cause])
      if (known === undefined) return `Its tools were not read yet${why === undefined ? '' : `: ${reasons[why.cause]}`}.`
      if (free !== null && free < needed) return `${gigabytes(free)} are free and the update needs ${gigabytes(needed)}. Free space there first.`
      return null
    }
    const stops = blocked()

    return {
      host: machine.id,
      name: machine.name,
      checkedAt: known?.at ?? null,
      steps,
      blocked: stops,
      busy: stops !== null || why === undefined ? null : sentenceOf(reasons[why.cause]),
    } satisfies HostToolsPlan
  })

  const stepsToRun = (plan: HostToolsPlan) => (plan.blocked === null ? plan.steps.filter(step => step.by === 'notrecode') : [])

  const planIdOf = (plans: ReadonlyArray<HostToolsPlan>) => {
    const exact = plans.map(plan => [plan.host, stepsToRun(plan).map(({ tool, from, to, command }) => [tool, from, to, command])])
    return Effect.map(digest.digestHex(Digest.sha256, new TextEncoder().encode(JSON.stringify(exact))), hex => hex.slice(0, 16))
  }

  const summaryOf = (plans: ReadonlyArray<HostToolsPlan>, verb: string) => {
    const machines = plans.filter(plan => stepsToRun(plan).length > 0)
    const tools = machines.reduce((sum, plan) => sum + stepsToRun(plan).length, 0)
    const listed = machines.map(
      plan =>
        `${plan.name}: ${stepsToRun(plan)
          .map(({ tool, from, to }) => `${tool} ${from} → ${to}`)
          .join(', ')}`,
    )
    return `${verb} ${counted(tools, 'tool')} on ${counted(machines.length, 'machine')} (${listed.join('; ')})`
  }

  /** The plan, or the start of it when `approve` names exactly these steps. */
  const request = Effect.fn('fleet tools update')(function* (input: {
    readonly machines: ReadonlyArray<Machine>
    readonly every: boolean
    readonly approve: string | undefined
  }) {
    yield* Deferred.await(loaded)
    const machines = yield* Effect.forEach(input.machines, machine => planOf(machine, input.approve === undefined))
    const planId = yield* planIdOf(machines)
    const answer = (started: boolean, summary: string): ToolsUpdateOutput => ({ planId, started, machines, summary })
    const chosen = machines.filter(plan => stepsToRun(plan).length > 0)
    if (input.approve !== undefined && input.approve !== planId)
      return answer(false, 'The plan changed since you saw it, so nothing was started. This is the new one.')
    if (chosen.length === 0) return answer(false, machines.find(plan => plan.blocked !== null)?.blocked ?? 'There is nothing NOTREcode can update.')
    if (input.approve === undefined) return answer(false, `${summaryOf(machines, 'would update')}. Nothing was changed; approve with ${planId}`)

    const askedAt = WallClock.currentTimeMillis()
    for (const [index, plan] of chosen.entries())
      updates.set(plan.host, {
        host: plan.host,
        group: input.every ? `${planId}-${askedAt}` : null,
        // Machines of one press keep the order they were listed in.
        askedAt: askedAt + index,
        endedAt: null,
        state: 'waiting',
        sentence: null,
        stopping: false,
        steps: stepsToRun(plan).map(({ tool, from, to, command, undo }) => ({
          tool,
          from,
          to,
          command: command ?? '',
          undo,
          state: 'waiting',
          found: null,
          problem: null,
        })),
      })
    yield* keep
    yield* Queue.offer(poke, undefined)

    return answer(true, summaryOf(machines, 'updating'))
  })

  const stopOne = Effect.fnUntraced(function* (update: HostToolsUpdate) {
    const { host } = update
    // Nothing ran, or it ended: there is no result to keep.
    if (!isLive(update) || (update.state === 'waiting' && update.steps.every(step => step.state === 'waiting'))) {
      updates.delete(host)
      yield* keep
      yield* coordinator.hosts.hold(host, null)

      return isLive(update) ? 'cancelled' : 'dismissed'
    }
    if (update.steps.some(step => step.state === 'running')) {
      yield* change(host, { stopping: true })

      return 'stopping'
    }
    yield* end(host, 'stopped', 'Stopped before the next tool.')

    return 'cancelled'
  })

  return {
    /** The driver: reads what an earlier server left, then works until a newer generation of the plugin takes over. */
    drive: (handle: Pick<KernelHandleShape, 'retired'>) => load.pipe(Effect.andThen(repeatWhileCurrent(handle, next)(pass)), Effect.raceFirst(handle.retired)),
    request,
    /** The update of each machine that has one. */
    current: Effect.map(Deferred.await(loaded), (): ReadonlyMap<string, HostToolsUpdate> => updates),
    stop: Effect.fn('fleet tools update stop')(function* (host: string | undefined) {
      yield* Deferred.await(loaded)
      const chosen = [...updates.values()].filter(update => host === undefined || update.host === host)
      const ends = yield* Effect.forEach(chosen, stopOne)
      const many = (what: string) => ends.filter(each => each === what).length
      if (chosen.length === 0) return 'No update of tools waits, runs or shows a result.'

      return [
        many('cancelled') === 0 ? '' : `cancelled ${counted(many('cancelled'), 'update')}`,
        many('stopping') === 0 ? '' : `${counted(many('stopping'), 'update')} will stop after the tool it is on`,
        many('dismissed') === 0 ? '' : `dismissed ${counted(many('dismissed'), 'result')}`,
      ]
        .filter(Boolean)
        .join(', ')
    }),
    forget: (host: string) => Effect.suspend(() => (updates.delete(host) ? keep : Effect.void)),
  }
})

export const HostToolUpdates = { make }
