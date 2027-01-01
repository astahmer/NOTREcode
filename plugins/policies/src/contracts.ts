import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Binary deny rules, ported from `@dshfiles/policies` 0.1.0 (MIT): `src/policies.ts` (the rule and its matcher),
 * `src/api.ts` (`policies_list`, `policy_check`) and `src/settings.ts` (the rule fields and their meaning).
 *
 * Approval modes decide whether a call may run or must ask; a policy decides it never runs. The DSH plugin read its
 * rules from one live settings namespace; here they come from two places: the plugin configuration (installation
 * rules, read-only through operations) and the rules a person saves with `policies.save` (SQLite).
 */

const RuleName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)).annotate({
  description: 'Short name shown in the refusal, such as “no force push”; saving a deny policy with the same name replaces it.',
})

/** The fields of one rule, as the DSH settings schema described them. */
const PolicyRuleFields = {
  tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: 'Operation id or agent tool name the deny policy covers; `*` matches any run of characters (`shell.run`, `shell_*`, `mcp.*`, `*`).',
  }),
  match: Schema.String.check(Schema.isMaxLength(2_000)).annotate({
    description: 'Regular expression tested against the call’s input as JSON (`git push.*--force`). Empty denies every call of the tool.',
  }),
  reason: Schema.String.check(Schema.isMaxLength(1_000)).annotate({ description: 'Why it is denied; the agent reads it in the refusal.' }),
  enabled: Schema.Boolean.annotate({ description: 'Off keeps the deny policy without applying it.' }),
}

export const PolicyRule = Schema.Struct({ name: RuleName, ...PolicyRuleFields })
export type PolicyRule = typeof PolicyRule.Type

/** Where a rule comes from: the plugin configuration (change it there) or `policies.save`. */
const RuleSource = Schema.Literals(['config', 'saved'])
type RuleSource = typeof RuleSource.Type

export const ListedRule = Schema.Struct({ ...PolicyRule.fields, source: RuleSource })
export type ListedRule = typeof ListedRule.Type

export class PolicyPatternInvalid extends Schema.TaggedError<PolicyPatternInvalid>()('PolicyPatternInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class PolicyStorageFailure extends Schema.TaggedError<PolicyStorageFailure>()('PolicyStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const policiesList = defineOperation({
  id: 'policies.list',
  kind: 'query',
  description:
    'List the deny policies: which operation or tool each covers, the input pattern, the reason, whether it is on and whether it comes from settings or was saved. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ rules: Schema.Array(ListedRule) }),
  error: PolicyStorageFailure,
})

export const policiesCheck = defineOperation({
  id: 'policies.check',
  kind: 'query',
  description: 'Whether a call of this operation (or agent tool) with this input would be denied by a policy, without running it. A dry run; read-only.',
  input: Schema.Struct({
    tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({ description: 'Operation id or agent tool name.' }),
    arguments: Schema.optionalKey(Schema.Json).annotate({ description: 'The call’s input, as JSON.' }),
  }),
  output: Schema.Struct({ denied: Schema.Boolean, rule: Schema.NullOr(Schema.String), reason: Schema.NullOr(Schema.String) }),
  error: PolicyStorageFailure,
})

export const policiesSave = defineOperation({
  id: 'policies.save',
  kind: 'mutation',
  description:
    'Save a deny policy (a deny policy with the same name is replaced). Only a person can change policies, or the owner’s own agent in full access, which tells the owner; any other agent call is refused. Runs only when the person asked.',
  personOnly: {
    step: 'save it with `notre policies save <name> --tool <operation> --match <regex>`',
    undo: 'remove it with `notre policies remove <name> --confirm`',
  },
  input: Schema.Struct({
    name: RuleName,
    tool: PolicyRuleFields.tool,
    match: Schema.optionalKey(PolicyRuleFields.match),
    reason: Schema.optionalKey(PolicyRuleFields.reason),
    enabled: Schema.optionalKey(PolicyRuleFields.enabled),
  }),
  output: Schema.Struct({ rule: PolicyRule, replaced: Schema.Boolean }),
  error: Schema.Union([PolicyPatternInvalid, PolicyStorageFailure]),
})

export const policiesRemove = defineOperation({
  id: 'policies.remove',
  kind: 'mutation',
  description:
    'Delete a saved deny policy. Requires confirm: true. Only a person can change policies, or the owner’s own agent in full access, which tells the owner; deny policies from settings are changed in Settings. Runs only when the person asked.',
  personOnly: {
    optIn: 'confirm',
    step: 'remove it with `notre policies remove <name> --confirm`',
    undo: 'save it again with `notre policies save <name> --tool <operation> --match <regex>`',
  },
  input: Schema.Struct({ name: RuleName, confirm: Schema.Literal(true).annotate({ description: 'Must be true: the deny policy stops applying at once.' }) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: PolicyStorageFailure,
})

export const operations = [policiesList, policiesCheck, policiesSave, policiesRemove] as const

const ConfiguredRule = Schema.Struct({
  name: RuleName,
  tool: PolicyRuleFields.tool,
  match: Schema.optionalKey(PolicyRuleFields.match),
  reason: Schema.optionalKey(PolicyRuleFields.reason),
  enabled: Schema.optionalKey(PolicyRuleFields.enabled),
})

/** `plugins.builtin.policies.config`. Every field has a default: enabling the plugin with no rules denies nothing. */
export const PoliciesOptions = Schema.Struct({
  /** Installation rules, read-only through operations. A pattern that does not compile denies every call of its tool. */
  rules: Schema.optionalKey(Schema.Array(ConfiguredRule)).annotate({
    description: 'Installation deny policies, read-only through operations. A pattern that does not compile denies every call of its tool.',
  }),
  /** Participant kinds policies do not bind. Default `['human']`: a person calling a command directly is not refused. */
  exempt: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Participant kinds policies do not bind. Default `['human']`: a person calling a command directly is not refused.",
  }),
})
export type PoliciesOptions = typeof PoliciesOptions.Type
