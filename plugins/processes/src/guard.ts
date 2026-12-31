import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Duration, Effect, Option, Schema, Semaphore } from 'effect'
import { Process } from './contracts.ts'
import { type CommandLimit, type GuardAcquireInput, type GuardAcquireResult, type GuardReleaseInput, type ResolvedCommandLimit, SpawnLimits } from './limits.ts'
import type { SupervisorClient } from './supervisor/client.ts'

interface Ticket {
  readonly ticket: string
  readonly limit: ResolvedCommandLimit
  readonly command: string
  readonly processName: string | undefined
  /** False for a supervisor record over the limit: nothing to give back when it goes, but still counted. */
  readonly holdsPermit: boolean
}

const limitKey = (limit: ResolvedCommandLimit) => limit.command.trim().toLowerCase()

const sameLimit = (left: ResolvedCommandLimit, right: ResolvedCommandLimit) => limitKey(left) === limitKey(right)

const messageOf = (input: { readonly limit: ResolvedCommandLimit; readonly running: number; readonly reason: 'limit' | 'wait-timeout' }) =>
  input.reason === 'wait-timeout'
    ? `${input.limit.command} is limited to ${input.limit.max} at a time and none freed up within ${input.limit.waitMs} ms (${input.running} running)`
    : `${input.limit.command} is limited to ${input.limit.max} at a time and ${input.running} already run`

const hintOf = (limit: ResolvedCommandLimit) =>
  `Wait for one to finish, stop one (notre machine end-surplus), or raise the \`${limit.command}\` limit in the processes plugin config.`

/**
 * The in-process spawn guard: one semaphore per configured limit, tickets for whoever holds a slot, and a reconcile
 * against the supervisor so a process that outlived its kernel still counts. A shell or language-server slot is
 * released by the caller's finalizer; a supervised slot follows its process name until it stops or the supervisor says
 * it is gone.
 */
export const makeSpawnGuard = (input: { readonly limits: ReadonlyArray<CommandLimit>; readonly client: SupervisorClient }): SpawnGuard => {
  const limits = SpawnLimits.resolve(input.limits)
  const semaphores = new Map<string, Semaphore.Semaphore>()
  const tickets = new Map<string, Ticket>()
  const byProcess = new Map<string, string>()

  const semaphoreOf = (limit: ResolvedCommandLimit): Semaphore.Semaphore => {
    const key = limitKey(limit)
    const existing = semaphores.get(key)
    if (existing !== undefined) return existing
    const created = Semaphore.makeUnsafe(limit.max)
    semaphores.set(key, created)
    return created
  }

  const runningOf = (limit: ResolvedCommandLimit) => [...tickets.values()].filter(ticket => sameLimit(ticket.limit, limit)).length

  const releaseTicket = (ticketId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const ticket = tickets.get(ticketId)
      if (ticket === undefined) return false
      tickets.delete(ticketId)
      if (ticket.processName !== undefined && byProcess.get(ticket.processName) === ticketId) byProcess.delete(ticket.processName)
      if (ticket.holdsPermit) yield* semaphoreOf(ticket.limit).release(1)

      return true
    })

  const refused = (options: {
    readonly command: string
    readonly limit: ResolvedCommandLimit
    readonly reason: 'limit' | 'wait-timeout'
  }): GuardAcquireResult => {
    const running = Math.max(options.limit.max, runningOf(options.limit))
    return {
      _tag: 'Refused',
      command: options.command,
      limit: options.limit,
      running,
      reason: options.reason,
      message: messageOf({ limit: options.limit, running, reason: options.reason }),
      hint: hintOf(options.limit),
    }
  }

  const register = (options: {
    readonly command: string
    readonly limit: ResolvedCommandLimit
    readonly processName: string | undefined
    readonly holdsPermit: boolean
  }): Effect.Effect<GuardAcquireResult> =>
    Effect.gen(function* () {
      if (options.processName !== undefined) {
        const existingId = byProcess.get(options.processName)
        const existing = existingId === undefined ? undefined : tickets.get(existingId)
        if (existing !== undefined) {
          if (options.holdsPermit) yield* semaphoreOf(options.limit).release(1)
          return { _tag: 'Granted', ticket: existing.ticket, reused: true, limit: existing.limit, running: runningOf(existing.limit) }
        }
      }
      const ticket = WallClock.randomId()
      const held: Ticket = {
        ticket,
        limit: options.limit,
        command: options.command,
        processName: options.processName,
        holdsPermit: options.holdsPermit,
      }
      tickets.set(ticket, held)
      if (options.processName !== undefined) byProcess.set(options.processName, ticket)

      return { _tag: 'Granted', ticket, reused: false, limit: options.limit, running: runningOf(options.limit) }
    })

  const reconcile = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const attached = yield* input.client.attach
      if (!attached) {
        const supervised = [...tickets.values()].filter(ticket => ticket.processName !== undefined).map(ticket => ticket.ticket)
        yield* Effect.forEach(supervised, releaseTicket, { discard: true })
        return
      }
      const listed = yield* input.client.call({ op: 'list', input: {}, output: Schema.Array(Process), timeoutMs: 5_000 }).pipe(Effect.option)
      if (Option.isNone(listed)) return
      const active = listed.value.filter(record => record.status === 'running' || record.status === 'orphaned')
      const activeNames = new Set(active.map(record => record.name))
      const stale = [...tickets.values()]
        .filter(ticket => ticket.processName !== undefined && !activeNames.has(ticket.processName))
        .map(ticket => ticket.ticket)
      yield* Effect.forEach(stale, releaseTicket, { discard: true })
      yield* Effect.forEach(
        active,
        record =>
          Effect.gen(function* () {
            const matched = SpawnLimits.match(record.command, limits)
            if (matched === undefined || byProcess.has(record.name)) return
            const held = yield* semaphoreOf(matched).takeIfAvailable(1)
            yield* register({ command: record.command, limit: matched, processName: record.name, holdsPermit: held })
          }),
        { discard: true },
      )
    })

  const acquire = (request: GuardAcquireInput): Effect.Effect<GuardAcquireResult> =>
    Effect.gen(function* () {
      const limit = SpawnLimits.match(request.command, limits)
      if (limit === undefined) return { _tag: 'Unlimited' } as const
      const existingId = request.processName === undefined ? undefined : byProcess.get(request.processName)
      const existing = existingId === undefined ? undefined : tickets.get(existingId)
      if (existing !== undefined) {
        return { _tag: 'Granted', ticket: existing.ticket, reused: true, limit: existing.limit, running: runningOf(existing.limit) } as const
      }
      yield* reconcile()
      const afterReconcileId = request.processName === undefined ? undefined : byProcess.get(request.processName)
      const afterReconcile = afterReconcileId === undefined ? undefined : tickets.get(afterReconcileId)
      if (afterReconcile !== undefined) {
        return { _tag: 'Granted', ticket: afterReconcile.ticket, reused: true, limit: afterReconcile.limit, running: runningOf(afterReconcile.limit) } as const
      }
      const semaphore = semaphoreOf(limit)
      if (limit.mode === 'refuse') {
        if (!(yield* semaphore.takeIfAvailable(1))) return refused({ command: request.command, limit, reason: 'limit' })
        return yield* register({ command: request.command, limit, processName: request.processName, holdsPermit: true })
      }
      if (yield* semaphore.takeIfAvailable(1)) {
        return yield* register({ command: request.command, limit, processName: request.processName, holdsPermit: true })
      }
      const waited = yield* semaphore.take(1).pipe(Effect.timeoutOption(Duration.millis(limit.waitMs)))
      if (Option.isNone(waited)) return refused({ command: request.command, limit, reason: 'wait-timeout' })
      return yield* register({ command: request.command, limit, processName: request.processName, holdsPermit: true })
    })

  const release = (request: GuardReleaseInput): Effect.Effect<{ readonly released: boolean }> =>
    Effect.gen(function* () {
      const ticketId = request.ticket ?? (request.processName === undefined ? undefined : byProcess.get(request.processName))
      if (ticketId === undefined) return { released: false }
      const released = yield* releaseTicket(ticketId)

      return { released }
    })

  return { limits, acquire, release }
}

export interface SpawnGuard {
  readonly limits: ReadonlyArray<ResolvedCommandLimit>
  readonly acquire: (input: GuardAcquireInput) => Effect.Effect<GuardAcquireResult>
  readonly release: (input: GuardReleaseInput) => Effect.Effect<{ readonly released: boolean }>
}
