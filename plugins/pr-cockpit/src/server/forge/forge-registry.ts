import { Context, Option } from 'effect'
import type { ForgeHost } from '../../domain/forge-repository.ts'
import type { ForgeStrategy } from './forge-strategy.ts'

export interface ForgeRegistryShape {
  readonly strategyFor: (host: ForgeHost) => Option.Option<ForgeStrategy>
  readonly strategyForSshHost: (host: ForgeHost) => Option.Option<ForgeStrategy>
  readonly strategies: () => ReadonlyArray<ForgeStrategy>
}

export class ForgeRegistry extends Context.Service<ForgeRegistry, ForgeRegistryShape>()('pr-cockpit/server/forge/ForgeRegistry') {}

export const makeForgeRegistry = (strategies: ReadonlyArray<ForgeStrategy>): ForgeRegistryShape => {
  const byHost = new Map(strategies.map(strategy => [strategy.host, strategy]))
  const bySshHost = new Map(strategies.flatMap(strategy => [strategy.host, ...strategy.sshOnlyHosts].map(host => [host, strategy] as const)))
  return ForgeRegistry.of({
    strategyFor: host => Option.fromNullishOr(byHost.get(host)),
    strategyForSshHost: host => Option.fromNullishOr(bySshHost.get(host)),
    strategies: () => strategies,
  })
}
