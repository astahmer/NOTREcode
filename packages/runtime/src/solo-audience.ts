import type { RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { Match } from 'effect'

/**
 * Who a notification reaches on a solo installation (`sharing.ts`), where no roster plugin is loaded: the owners, as
 * membership answers before the first organization (`MembershipAudience.owners`: `local` and the configured participant).
 * A thread or an approval there has nobody else to reach; a named participant is reached as named, the caller as itself,
 * and a team needs the team plugin's signed roster, so Team answers nobody and stays refused.
 */
export const soloAudience = (options: {
  readonly request: RouteRequest
  readonly owners: ReadonlyArray<string>
  readonly caller: string
}): ReadonlyArray<string> => {
  const owners = [...new Set(options.owners)].sort()
  const audience = options.request.audience
  return Match.valueTags(audience, {
    Participant: ({ participant }) => [participant],
    Caller: () => [options.caller],
    Owner: () => owners,
    Deciders: () => owners,
    Thread: ({ except }) => owners.filter(id => id !== except),
    Team: () => [],
  })
}
