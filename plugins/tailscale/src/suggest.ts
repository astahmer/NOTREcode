import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { serversSuggest } from '@notrecode/paired-servers/contracts'
import { Effect } from 'effect'
import type { Machine, TailscaleUnavailable } from './contracts.ts'

/** Computers that can run `notre serve`; phones and tablets cannot, so they are never offered. */
const desktopOs = new Set(['macos', 'linux', 'windows', 'freebsd'])

const suggestionOf = (machine: Machine, notrePort: number) => ({
  name: machine.name,
  url: `http://${machine.dnsName}:${notrePort}`,
  source: 'tailscale',
  online: machine.online,
  os: machine.os === '' ? null : machine.os,
})

/**
 * Wraps paired-servers' `servers.suggest` (only while paired-servers is loaded): appends this tailnet's computers, already sorted
 * online first, and turns an unavailable tailscale into one note with its hint. No peer is probed: Test connection does
 * that once the person picks one.
 */
export const suggestMachines = (options: {
  readonly machines: Effect.Effect<ReadonlyArray<Machine>, TailscaleUnavailable>
  readonly notrePort: number
}): EachContribution =>
  whenLoaded(
    contribute(serversSuggest).around({
      name: 'tailscale',
      wrap: next => input =>
        Effect.gen(function* () {
          const before = yield* next(input)
          const found = yield* options.machines.pipe(
            Effect.map(machines => ({
              machines: machines.filter(machine => desktopOs.has(machine.os.toLowerCase())).map(machine => suggestionOf(machine, options.notrePort)),
              notes: [],
            })),
            Effect.catch(error => Effect.succeed({ machines: [], notes: [{ source: 'tailscale', message: `${error.message}. ${error.hint}` }] })),
          )

          return { machines: [...before.machines, ...found.machines], notes: [...before.notes, ...found.notes] }
        }),
    }),
  )
