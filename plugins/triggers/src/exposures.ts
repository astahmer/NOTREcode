import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  triggersCreate,
  triggersDisable,
  triggersEnable,
  triggersRunNow,
  triggersGet,
  triggersHistory,
  triggersList,
  triggersRemove,
  triggersSources,
  triggersUpdate,
  wakeMe,
} from './contracts.ts'

/**
 * One trigger as prose, for the commands that change exactly one (`notre triggers enable`, `disable`): the state word
 * first, because that is what the command did, then what the trigger watches.
 */
const triggerLine = '{enabled|yes:on}{enabled|no:off} {id} · {source.type} · {summary} · {fires} run{fires|map:1=,*=s} · {name}'

/** One fire: what happened, to which trigger, and why it happened (or did not). */
const fireLine = '{outcome} · {triggerId} · {reason}'

/**
 * The triggers offered as tools, with how `notre triggers …` (and the TUI and web palette) show them. `wake.me` is
 * `notre wake <thread> on …` (hand-written: its source word and target are positional); `triggers.remove` is the generated
 * `notre triggers remove <id> --yes`, with `notre triggers delete` as its unlisted alias (the word a person reaches for).
 *
 * The lists are `Table` specs: the CLI pads the columns to the terminal it has, the palette draws the same rows as a
 * table, and an id or a trigger's type is never the column a narrow terminal shortens. Ages stay out of these templates
 * (`triggers.list` prints no clock, `triggers.history` the ISO instant), because a template is data the server renders:
 * a relative age is the reader's clock, and `--json` carries the instant for anything that needs to do that arithmetic.
 */
export const triggerExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: triggersList.id,
    cli: { capabilities: [], flags: { threadId: 'thread' } },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'ID', value: '{id}' },
        { label: 'STATE', value: '{enabled|yes:on}{enabled|no:off}' },
        { label: 'SOURCE', value: '{source.type}' },
        { label: 'RUNS', value: '{fires}' },
        { label: 'WHAT RUNS IT', value: '{summary}' },
      ],
      empty: 'no triggers yet; next: notre wake <thread> on timer 30m',
    },
  },
  // The whole definition, source config included: pretty JSON is its rendering.
  { _tag: 'Tool', operation: triggersGet.id, cli: { capabilities: [], path: ['triggers', 'show'], aliases: [['triggers', 'get']] } },
  {
    _tag: 'Tool',
    operation: triggersHistory.id,
    cli: { capabilities: [], positional: ['id'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'RAN', value: '{at|time}' },
        { label: 'OUTCOME', value: '{outcome}' },
        { label: 'TRIGGER', value: '{triggerId}' },
        { label: 'WHY', value: '{reason}' },
      ],
      empty: 'nothing has run yet; next: notre triggers run-now {@input.id|default:<id>} --dry-run',
    },
  },
  {
    _tag: 'Tool',
    operation: triggersSources.id,
    cli: { capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'SOURCE', value: '{type}' },
        { label: 'WHAT RUNS IT', value: '{description}' },
      ],
    },
  },
  { _tag: 'Tool', operation: triggersCreate.id },
  { _tag: 'Tool', operation: triggersUpdate.id },
  { _tag: 'Tool', operation: triggersEnable.id, cli: { capabilities: [] }, render: { _tag: 'Text', lines: [triggerLine] } },
  { _tag: 'Tool', operation: triggersDisable.id, cli: { capabilities: [] }, render: { _tag: 'Text', lines: [triggerLine] } },
  { _tag: 'Tool', operation: triggersRunNow.id, render: { _tag: 'Text', lines: [fireLine] } },
  { _tag: 'Tool', operation: wakeMe.id },
  {
    _tag: 'Tool',
    operation: triggersRemove.id,
    destructive: true,
    cli: { capabilities: [], path: ['triggers', 'remove'], aliases: [['triggers', 'delete']] },
    render: {
      _tag: 'Text',
      lines: ['removed {id} · {source.type} · {summary}; its history stays (notre triggers history {id}).'],
    },
  },
]

/** The harness catalog’s triggers rows, moved next to the plugin that owns them (composition wave 6c). */
export const catalogEntries: ReadonlyArray<Exposure> = [
  { _tag: 'Internal', operation: 'triggers.run', reason: 'subscription: the trigger supervisor `notre serve` holds; triggers.history is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'triggers.watch',
    reason: 'subscription: a live view follows it to read triggers.list again; triggers.list is the exposed read',
  },

  { _tag: 'Internal', operation: 'triggers.source', reason: 'subscription internal to the triggers plugin: one source’s events from its cursor' },

  { _tag: 'Internal', operation: 'triggers.admit', reason: 'guard seam: budgets refuse a trigger run here' },

  { _tag: 'Internal', operation: 'triggers.wakeWords', reason: 'wording seam: what a wake without a message shows in its thread' },

  { _tag: 'Internal', operation: 'triggers.check', reason: 'internal to the triggers plugin: decodes a source config' },

  { _tag: 'Internal', operation: 'triggers.webhook', reason: 'one HTTP delivery to a webhook trigger, verified by its signature' },
]
