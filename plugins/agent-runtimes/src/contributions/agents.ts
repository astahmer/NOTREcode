import { agentsGet, agentsList } from '@notrecode/agent-loop/contracts'
import { agentExternalModels, type ExternalModelCatalog } from '@notrecode/agent-runtime-contracts/cli'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option } from 'effect'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/**
 * This runtime's `agents.list` row: its entry, whether this machine has its CLI, and — when the caller asked
 * (`includeModels: true`) — its CLI's own model ids, read through the account plugin's seam. The read decorates the
 * row this finalize publishes, so it runs after the list exists and never on a plain list. A caller that names a `model`
 * gets the row only when this runtime runs that model.
 */
const agentsRows = (sources: RuntimeSources): ReadonlyArray<Contribution> => [
  contribute(agentsList).finalize({
    name: sources.definition.id,
    map: (agents, input) =>
      Effect.gen(function* () {
        const { id } = sources.definition
        const catalog = Effect.gen(function* () {
          const kernel = yield* Kernel
          const knows = Option.isSome(yield* Effect.option(kernel.operation(agentExternalModels.id)))
          if (!knows) return undefined

          return yield* kernel
            .invoke(agentExternalModels, { agent: id, read: input.readModels === true })
            .pipe(Effect.orElseSucceed((): ExternalModelCatalog => ({ choices: [], state: 'unavailable', detail: 'the catalog read failed' })))
        })
        // Which CLI runs a model: the one the id starts with, alone; else each whose catalog lists it.
        const named = input.model?.split('/')[0]
        if (named !== undefined && named !== id) {
          if (agents.some(agent => agent.id === named)) return agents
          const listing = yield* catalog
          if (!(listing?.choices ?? []).some(choice => choice.id === input.model)) return agents
        }
        // Add this runtime's entry, leaving every other entry as its own plugin described it. A runtime is never the
        // default: a turn names it, or its thread does.
        const others = named === id ? [] : agents
        const listed = others.some(agent => agent.id === id) ? others : [...others, sources.info]
        const available = yield* sources.installed
        const marked = listed.map(agent => (agent.id === id ? { ...agent, available } : agent))
        const models = input.includeModels === true ? yield* catalog : undefined
        if (models === undefined) return marked

        return marked.map(row => (row.id === id ? { ...row, modelChoices: models.choices, modelCatalog: { state: models.state, detail: models.detail } } : row))
      }),
  }),
  contribute(agentsGet).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input => (input.id === sources.definition.id ? Effect.succeed(sources.info) : next(input)),
  }),
]

export const agentsDomain: ContributionDomain = { file: 'agents.ts', order: 5, build: agentsRows }
