import { Schema } from 'effect'
import { ModelId } from './contracts.ts'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'

const Defaults = Schema.Struct({
  effort: Schema.optionalKey(ReasoningEffort),
  contextCap: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({ title: 'Context cap (tokens)' }),
})
/** The groups of models that share an effort and a context cap. Apart from `settings.ts`, which reads `Config`: the page's shared chunk stays without it. */
export const ModelGroups = Schema.Record(
  Schema.String,
  Schema.Struct({
    routes: Schema.Array(ModelId).annotate({ description: 'Exact route IDs, including the provider or agent CLI prefix.' }),
    ...Defaults.fields,
    providers: Schema.optionalKey(Schema.Record(Schema.String, Defaults)).annotate({ description: 'Override individual values by provider or agent CLI id.' }),
  }),
)
  .annotate({
    title: 'Shared defaults',
    format: 'model-groups',
    description: 'Share effort and context limits across models, with optional provider overrides.',
  })
  .check(
    Schema.makeFilter(groups => {
      const routes = Object.values(groups).flatMap(group => group.routes)
      return new Set(routes).size === routes.length || 'List each route in only one group.'
    }),
  )
