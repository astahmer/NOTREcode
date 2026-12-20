import type { RouteRequest } from '@notrecode/runtime-contracts/notifications'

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
  switch (audience._tag) {
    case 'Participant':
      return [audience.participant]
    case 'Caller':
      return [options.caller]
    case 'Owner':
    case 'Deciders':
      return owners
    case 'Thread':
      return owners.filter(id => id !== audience.except)
    case 'Team':
      return []
  }
}
