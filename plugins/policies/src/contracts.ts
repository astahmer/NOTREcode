import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * Permission rules, ported from `@dshfiles/policies` 0.1.0 (MIT): `src/policies.ts` (the rule and its matcher),
 * `src/api.ts` (`policies_list`, `policy_check`) and `src/settings.ts` (the rule fields and their meaning).
 *
 * A rule has an effect: `deny` refuses the call, `ask` prompts for a person's approval, `allow` lets the call run
 * without the approval prompt. Rules are evaluated deny, then ask, then allow, as Claude Code does; within one effect
 * the first matching rule decides and specificity changes nothing. A call no rule matches falls through to the approval
 * mode (`tools-core` `approvals`), which asks here unless a rule allowed it. Rules come from the configuration, from
 * `policies.save` (SQLite), and, while `claudeSettings` is on, from a trusted project's `.claude/settings*.json` and
 * `~/.claude/settings.json` using Claude Code's `Tool` and `Tool(specifier)` syntax.
 */

const RuleName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)).annotate({
  description: 'Short name shown in the refusal, such as “no force push”; saving a policy with the same name replaces it.',
})

export const PolicyEffect = Schema.Literals(['deny', 'ask', 'allow']).annotate({
  description: 'What a matching call does: `deny` refuses it, `ask` prompts, `allow` lets it run without the prompt.',
})
export type PolicyEffect = typeof PolicyEffect.Type

/** The fields of one rule, as the DSH settings schema described them, plus its effect. */
const PolicyRuleFields = {
  tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: 'Operation id or agent tool name the policy covers; `*` matches any run of characters (`shell.run`, `shell_*`, `mcp.*`, `*`).',
  }),
  match: Schema.String.check(Schema.isMaxLength(2_000)).annotate({
    description:
      'Regular expression tested against the call’s input as JSON (`git push.*--force`). Empty matches every call of the tool.',
  }),
  reason: Schema.String.check(Schema.isMaxLength(1_000)).annotate({ description: 'Why it applies; the agent reads it in the refusal or prompt.' }),
  enabled: Schema.Boolean.annotate({ description: 'Off keeps the policy without applying it.' }),
  effect: PolicyEffect.pipe(Schema.withDecodingDefaultKey(Effect.succeed<PolicyEffect>('deny'))).annotate({
    description: 'What a matching call does: `deny` refuses it, `ask` prompts, `allow` lets it run without the prompt. Default `deny`.',
  }),
}

export const PolicyRule = Schema.Struct({ name: RuleName, ...PolicyRuleFields })
export type PolicyRule = typeof PolicyRule.Type

/** Where a rule comes from: the plugin configuration, `policies.save`, or one of Claude Code's settings files. */
export const RuleSource = Schema.Literals(['config', 'saved', 'claude-user', 'claude-project', 'claude-local'])
export type RuleSource = typeof RuleSource.Type

export const ListedRule = Schema.Struct({ ...PolicyRule.fields, source: RuleSource })
export type ListedRule = typeof ListedRule.Type

/** A Claude Code rule whose tool NOTREcode lacks: kept and reported, never silently dropped. */
export const UnmappedRule = Schema.Struct({
  rule: Schema.String,
  source: Schema.String,
  reason: Schema.String,
})
export type UnmappedRule = typeof UnmappedRule.Type

/** What the Claude Code settings reader found while `claudeSettings` is on. */
export const ClaudeInfo = Schema.Struct({
  /** The files read, in precedence order. */
  files: Schema.Array(Schema.String),
  /** Files skipped and why: not valid JSON, or a project that is not trusted. */
  skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  /** `permissions.defaultMode` as the Claude settings write it, the highest-priority file winning. */
  defaultMode: Schema.NullOr(Schema.String),
  /** The NOTREcode approval mode that `defaultMode` maps onto; null for `plan` and unknown values. */
  mode: Schema.NullOr(Schema.Literals(['ask', 'auto-edit', 'auto-review', 'full-access'])),
  /** When `defaultMode` is `dontAsk`: unmatched calls that would ask are denied instead. */
  dontAsk: Schema.Boolean,
  /** Why `defaultMode` sets no starting mode (`plan`, an unknown value) and what to do instead. */
  pending: Schema.NullOr(Schema.String),
})
export type ClaudeInfo = typeof ClaudeInfo.Type

export class PolicyChangeDenied extends Schema.TaggedError<PolicyChangeDenied>()('PolicyChangeDenied', {
  message: Schema.String,
  hint: Schema.String,
}) {}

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
    'List the permission policies: which operation or tool each covers, its effect (deny, ask or allow), the input pattern, the reason, whether it is on and where it comes from. Reports Claude Code rules whose tool NOTREcode lacks instead of dropping them, and what the Claude Code settings reader found while `claudeSettings` is on. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    rules: Schema.Array(ListedRule),
    unmapped: Schema.optionalKey(Schema.Array(UnmappedRule)),
    claude: Schema.optionalKey(ClaudeInfo),
  }),
  error: PolicyStorageFailure,
})

export const policiesCheck = defineOperation({
  id: 'policies.check',
  kind: 'query',
  description:
    'Whether a call of this operation (or agent tool) with this input would be denied, asked or allowed by the rules, without running it. A dry run; read-only.',
  input: Schema.Struct({
    tool: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({ description: 'Operation id or agent tool name.' }),
    arguments: Schema.optionalKey(Schema.Json).annotate({ description: 'The call’s input, as JSON.' }),
  }),
  output: Schema.Struct({
    verdict: PolicyEffect,
    denied: Schema.Boolean,
    rule: Schema.NullOr(Schema.String),
    reason: Schema.NullOr(Schema.String),
  }),
  error: PolicyStorageFailure,
})

export const policiesSave = defineOperation({
  id: 'policies.save',
  kind: 'mutation',
  description:
    'Save a policy (a policy with the same name is replaced). Only a person can change policies: an agent call is refused, because a policy the agent could lift would not bind it. Runs only when a person asked.',
  input: Schema.Struct({
    name: RuleName,
    tool: PolicyRuleFields.tool,
    match: Schema.optionalKey(PolicyRuleFields.match),
    reason: Schema.optionalKey(PolicyRuleFields.reason),
    enabled: Schema.optionalKey(PolicyRuleFields.enabled),
    effect: Schema.optionalKey(PolicyEffect),
  }),
  output: Schema.Struct({ rule: PolicyRule, replaced: Schema.Boolean }),
  error: Schema.Union([PolicyChangeDenied, PolicyPatternInvalid, PolicyStorageFailure]),
})

export const policiesRemove = defineOperation({
  id: 'policies.remove',
  kind: 'mutation',
  description:
    'Delete a saved policy. Requires confirm: true. Only a person can change policies; settings and Claude Code settings files own the rest, so change them there. Runs only when a person asked.',
  input: Schema.Struct({ name: RuleName, confirm: Schema.Literal(true).annotate({ description: 'Must be true: the policy stops applying at once.' }) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: Schema.Union([PolicyChangeDenied, PolicyStorageFailure]),
})

export const operations = [policiesList, policiesCheck, policiesSave, policiesRemove] as const

const ConfiguredRule = Schema.Struct({
  name: RuleName,
  tool: PolicyRuleFields.tool,
  match: Schema.optionalKey(PolicyRuleFields.match),
  reason: Schema.optionalKey(PolicyRuleFields.reason),
  enabled: Schema.optionalKey(PolicyRuleFields.enabled),
  effect: Schema.optionalKey(PolicyEffect),
})

/** `plugins.builtin.policies.config`. Every field has a default: enabling the plugin with no rules matches nothing. */
export const PoliciesOptions = Schema.Struct({
  /** Installation rules, read-only through operations. A pattern that does not compile matches every call of its tool. */
  rules: Schema.optionalKey(Schema.Array(ConfiguredRule)).annotate({
    description: 'Installation permission policies, read-only through operations. A pattern that does not compile matches every call of its tool.',
  }),
  /** Participant kinds policies do not bind. Default `['human']`: a person calling a command directly is not checked. */
  exempt: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Participant kinds policies do not bind. Default `['human']`: a person calling a command directly is not checked.",
  }),
  /**
   * Read Claude Code permission rules from `~/.claude/settings.json` and, for a trusted project, its
   * `.claude/settings.json` and `.claude/settings.local.json`: `permissions.allow`, `ask` and `deny` in Claude's
   * `Tool` and `Tool(specifier)` syntax, and `permissions.defaultMode` (`dontAsk` denies calls that would ask unless a
   * rule allows them). Off by default; the NOTREclaude pack turns it on.
   */
  claudeSettings: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Read Claude Code permission rules from `~/.claude/settings.json` and, for a trusted project, its `.claude/settings.json` and `.claude/settings.local.json`: `permissions.allow`, `ask` and `deny` in Claude’s `Tool` and `Tool(specifier)` syntax, and `permissions.defaultMode` (`dontAsk` denies calls that would ask unless a rule allows them). Off by default; the NOTREclaude pack turns it on.',
  }),
})
export type PoliciesOptions = typeof PoliciesOptions.Type
