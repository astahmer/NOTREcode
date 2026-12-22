import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.String.annotate({ [settingKindKey]: 'model' })
const Model = ModelId.check(Schema.isNonEmpty())
const Account = Schema.String.annotate({ [settingKindKey]: 'account' })

/** A named slot a template leaves for the owner to fill (`slots.<name>`): a model nobody here can name yet. */
const SlotName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/))

/** A route as the owner gives it: the model (`provider/model`) and the account that pays, when it is not the default. */
export const SlotRoute = Schema.Struct({ model: Model, account: Schema.optionalKey(Account) })
export type SlotRoute = typeof SlotRoute.Type

/**
 * A model family on one account (`<provider>/<model>` on `account`): the first of `prefer` that account's CLI lists, so a
 * CLI offered an older model still gets a route; the first of `prefer` when nothing lists that account's models.
 */
export const ListedRoute = Schema.Struct({
  provider: Schema.NonEmptyString,
  account: Account,
  prefer: Schema.NonEmptyArray(Schema.NonEmptyString),
})
export type ListedRoute = typeof ListedRoute.Type

/** One preferred route of a template: a model with its account, a model the account's CLI lists, or a slot the owner fills. */
export const TemplateRoute = Schema.Union([SlotRoute, ListedRoute, Schema.Struct({ slot: SlotName })])
export type TemplateRoute = typeof TemplateRoute.Type

/** The marks an agent can wear, drawn as outlined icons on its colour tile; `''` draws its name's first letter. */
export const agentGlyphNames = ['bot', 'search', 'compass', 'wrench', 'pen', 'flask', 'ruler', 'shield', 'book', 'bolt'] as const

/**
 * A role to create an agent from: its identity, brief, preset and effort, and the routes it prefers in order. The first
 * route this install can call becomes the agent's model and the rest its fallbacks, so a missing account falls through
 * to the next route instead of pinning one model.
 */
export const AgentTemplate = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
  name: Schema.NonEmptyString,
  glyph: Schema.Literals(['', ...agentGlyphNames]),
  description: Schema.String,
  instructions: Schema.String,
  /** An agent preset id (`notre presets list`): the tools the role keeps and the calls it refuses; null runs the host default. */
  preset: Schema.NullOr(Schema.NonEmptyString),
  reasoningEffort: ReasoningEffort,
  routes: Schema.Array(TemplateRoute).check(Schema.isMinLength(1)),
})
export type AgentTemplate = typeof AgentTemplate.Type

/** `plugins.builtin.agents.config`: templates replace the built-in ones whole; slots fill the routes templates leave open. */
export const AgentsOptions = Schema.Struct({
  templates: Schema.optionalKey(Schema.Array(AgentTemplate)).annotate({
    description: 'Roles to create agents from (`notre agents templates`), replacing the built-in ones whole.',
  }),
  slots: Schema.optionalKey(Schema.Record(Schema.String, SlotRoute)).annotate({
    description: 'The model (and paying account) each named slot of a template route stands for: `slots.<name>`.',
  }),
})
export type AgentsOptions = typeof AgentsOptions.Type
