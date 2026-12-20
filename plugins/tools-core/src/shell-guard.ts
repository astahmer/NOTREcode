import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Option } from 'effect'
import { shellGuard } from './contracts.ts'
import { claimSpawnSlot, releaseSpawnSlot } from './spawn-guard.ts'

interface Lease {
  readonly ticket: string
  readonly expiresAt: number
}

/**
 * Claude Code's Bash tool stops a command after 10 minutes at most, so a slot whose release never came (the session
 * died between its pre- and post-tool hooks) is given back a while after that.
 */
const defaultShellGuardLeaseMs = 15 * 60_000

/**
 * `shell.guard`: the spawn slot `shell.run` would claim, held for a command a launched agent runs with its own shell
 * tool. The admit guards `shell.run` has (the local-main guard) contribute to this operation too, so a refusal reaches
 * the hook as `OperationDenied` before any slot is taken.
 */
export const shellGuardContribution = Effect.fn('shell guard contribution')(function* (options: { readonly leaseMs?: number | undefined } = {}) {
  const leaseMs = options.leaseMs ?? defaultShellGuardLeaseMs
  const leases = new Map<string, Lease>()
  // The kernel the claims went through, so slots still held when this generation drains go back through it.
  let claimedThrough: Option.Option<KernelShape> = Option.none()

  const releaseKey = (key: string) =>
    Effect.suspend(() => {
      const lease = leases.get(key)
      if (lease === undefined) return Effect.void
      leases.delete(key)
      return releaseSpawnSlot(lease.ticket)
    })

  const releaseExpired = (now: number) =>
    Effect.forEach(
      [...leases].filter(([, lease]) => lease.expiresAt <= now).map(([key]) => key),
      releaseKey,
      { discard: true },
    )

  // A generation that drains gives its slots back: the next one starts with none, so nothing it never knew stays held.
  yield* Effect.addFinalizer(() =>
    Option.match(claimedThrough, {
      onNone: () => Effect.void,
      onSome: kernel => Effect.forEach([...leases.keys()], releaseKey, { discard: true }).pipe(Effect.provideService(Kernel, kernel)),
    }),
  )

  return contribute(shellGuard).impl({
    name: 'spawn-slot',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        claimedThrough = yield* Effect.serviceOption(Kernel)
        yield* releaseExpired(now)
        if (input._tag === 'Release') {
          yield* releaseKey(input.key)
          return { _tag: 'Allowed', held: false } as const
        }
        // A hook that fires twice for one tool call holds one slot.
        yield* releaseKey(input.key)
        const decision = yield* claimSpawnSlot(input.command)
        if (decision._tag === 'Refused') return { _tag: 'Refused', message: decision.message, hint: decision.hint } as const
        if (decision._tag !== 'Granted') return { _tag: 'Allowed', held: false } as const
        leases.set(input.key, { ticket: decision.ticket, expiresAt: now + leaseMs })

        return { _tag: 'Allowed', held: true } as const
      }),
  })
})
