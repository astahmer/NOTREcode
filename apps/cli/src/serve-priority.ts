import { Host, ProcessStanding } from '@notrecode/host'
import { notreCommandFor } from '@notrecode/runtime'
import { ServerPriority } from '@notrecode/runtime-contracts/server-priority'
import { Effect } from 'effect'
import { cliErrors } from './errors.ts'
import { Output } from './output.ts'
import { unattended } from './serve-successor.ts'

/**
 * A server keeps the priority of the shell that typed it, through every restart by itself, and nobody but root can raise it
 * (`@notrecode/runtime-contracts/server-priority`). So a `notre serve` typed in a lowered shell, an agent's, is refused on
 * the person's own home before it starts or replaces anything.
 *
 * What only warns: a machine that lowers every `node` by a rule of its own, because no other shell would help there; a start no person typed (a takeover's successor, a service unit, the guard), because refusing it would leave the
 * home with no server; another home, which is a scratch server; and `--allow-low-priority`.
 */
const decide = (input: {
  readonly standing: { readonly niceness: number | undefined; readonly idleClass: boolean }
  readonly allowed: boolean
  readonly successor: boolean
  readonly unattended: boolean
  /** The home is `$HOME/.notrecode`, the one a person's own server serves. */
  readonly ownHome: boolean
}): 'normal' | 'warn' | 'refuse' => {
  if (!ServerPriority.lowered(input.standing)) return 'normal'

  return input.standing.idleClass || input.allowed || input.successor || input.unattended || !input.ownHome ? 'warn' : 'refuse'
}

/** Refuses or warns, for a `notre serve` that is about to start or replace the server of `home`. */
const check = Effect.fn('serve priority check')(function* (options: { readonly home: string; readonly allowed: boolean; readonly successor: boolean }) {
  const host = yield* Host
  const standing = yield* ProcessStanding.of(host.pid)
  if (!ServerPriority.lowered(standing)) return
  const command = yield* notreCommandFor({ home: options.home })
  const verdict = decide({
    standing,
    allowed: options.allowed,
    successor: options.successor,
    unattended: yield* unattended,
    ownHome: command === 'notre',
  })
  if (verdict === 'refuse')
    return yield* cliErrors.failure(
      `this shell ${ServerPriority.summary(standing)}; the server it starts would stay that way, also after its own restarts`,
      `${ServerPriority.hint(standing, command)} To start it lowered on purpose, add --allow-low-priority.`,
      'config_invalid',
    )
  yield* (yield* Output).status(`warning: this server ${ServerPriority.summary(standing)}. ${ServerPriority.hint(standing, command)}`)
})

export const servePriority = { decide, check } as const
