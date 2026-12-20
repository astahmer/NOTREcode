import { agentsList } from '@notrecode/agent-loop/contracts'
import { accountsList } from '@notrecode/ai-accounts/contracts'
import { modelsList } from '@notrecode/models/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'

const decodeAgents = Schema.decodeUnknownEffect(Schema.toCodecJson(agentsList.output))
const decodeModels = Schema.decodeUnknownEffect(Schema.toCodecJson(modelsList.output))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.toCodecJson(accountsList.output))

/** One catalog read on the machine `host` names, through that server's link (`web.serverInvoke`), decoded with the local contract. */
const there = (host: string, operation: 'agents.list' | 'models.list' | 'accounts.list', input: Schema.Json) =>
  KernelClient.use(client => client.invokeById('web.serverInvoke', { server: host, operation, input }))

/**
 * What a paired server's thread can run on: that machine's agents, models and accounts, never this one's. An open fleet
 * thread's model picker and its header's route label read them here.
 */
export class FleetCatalog {
  static readonly agents = (host: string, input: typeof agentsList.input.Type) =>
    Effect.flatMap(
      Effect.flatMap(Schema.encodeUnknownEffect(Schema.toCodecJson(agentsList.input))(input), encoded => there(host, 'agents.list', encoded)),
      decodeAgents,
    )
  static readonly models = (host: string) => Effect.flatMap(there(host, 'models.list', {}), decodeModels)
  static readonly accounts = (host: string) => Effect.flatMap(there(host, 'accounts.list', {}), decodeAccounts)
}
