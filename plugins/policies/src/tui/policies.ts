import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * One rule as `policies.list` answers it: its name and tool glob, the input pattern, the reason the agent reads in the
 * refusal, whether it applies, and where it comes from. Read once at the screen boundary so the rows below take the
 * decoded type.
 */
const Rule = Schema.Struct({
  name: Schema.String,
  tool: Schema.String,
  match: Schema.String,
  reason: Schema.String,
  enabled: Schema.Boolean,
  effect: Schema.optionalKey(Schema.Literals(['deny', 'ask', 'allow'])),
  source: Schema.Literals(['config', 'saved', 'claude-user', 'claude-project', 'claude-local']),
})

const RuleList = Schema.Struct({ rules: Schema.Array(Rule) })

const Removed = Schema.Struct({ removed: Schema.Boolean })

const RowKey = Schema.Struct({ name: Schema.String, source: Schema.Literals(['config', 'saved', 'claude-user', 'claude-project', 'claude-local']) })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** What a rule covers, whether it applies and why: the effect and the scope a reader compares rules by. */
const detailOf = (rule: Schema.Schema.Type<typeof Rule>) =>
  [
    rule.tool,
    rule.match === '' ? 'any call' : `/${rule.match}/`,
    rule.enabled ? (rule.effect === 'ask' ? 'asks' : rule.effect === 'allow' ? 'allows' : 'denies') : 'off',
    ...(rule.reason === '' ? [] : [rule.reason]),
  ].join(' · ')

/** The installation rules first, then the saved ones, each by name: the order never depends on when a rule was saved. */
const order = (left: Schema.Schema.Type<typeof Rule>, right: Schema.Schema.Type<typeof Rule>): number =>
  (left.source === right.source ? 0 : left.source === 'config' ? -1 : 1) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const rules = ScreenSpecs.decode(RuleList, output).rules.toSorted(order)
  // No rule at all: one row says how the first one is made, instead of an empty list whose own keys do nothing.
  if (rules.length === 0) return [{ key: 'empty', label: 'No policy in force', detail: 'save one with notre policies save', data: {} }]
  return rules.map(rule => ({
    key: `${rule.source}:${rule.name}`,
    label: `${rule.enabled ? '⊘' : '○'} ${rule.name}`,
    detail: detailOf(rule),
    section: rule.source === 'config' ? 'installation' : rule.source === 'saved' ? 'saved' : 'claude',
    data: { name: rule.name, source: rule.source },
  }))
}

const removedText = (output: Schema.Json): string => {
  const removed = ScreenSpecs.decode(Removed, output)
  return removed.removed ? 'removed the saved deny policy: it stops applying now' : 'no saved deny policy had that name: it may come from settings'
}

/**
 * The deny rules this installation enforces: `/policies` lists them with their scope and whether they apply, `c` dry-runs
 * one call and shows the rule that would deny it, and `x` removes a saved rule after a second press. Saving a rule stays
 * a command (`notre policies save`), because a rule the agent could add would not bind it.
 */
const policiesScreen: ScreenSpec = {
  id: 'policies',
  title: 'Policies',
  slash: 'policies',
  load: { operation: 'policies.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'c',
      label: 'Check a call',
      operation: 'policies.check',
      // Both fields the dry run reads are seeded: the tool, and an empty arguments object, so a rule whose pattern only the
      // call's input decides is one the form can ask about without an argument-typed command line.
      input: () => ({ tool: '', arguments: {} }),
      confirm: false,
      after: 'form',
    },
    {
      key: 'x',
      label: 'Remove',
      operation: 'policies.remove',
      input: row => {
        if (row.key === 'empty') throw new Error('there is no saved policy to remove yet: save one with notre policies save')
        const { name, source } = keyOf(row)
        if (source === 'config') throw new Error('settings own that policy: change it in `plugins.builtin.policies.config`')
        if (source !== 'saved') throw new Error('a Claude Code settings file owns that policy: change it there')
        return { name, confirm: true }
      },
      confirm: true,
      after: 'result',
      format: removedText,
    },
  ],
}

export default policiesScreen
