import { type ScreenRow, type ScreenSpec, ScreenSpecs, type ScreenRowsContext } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Triggers screen: `/triggers` lists every trigger with the source it watches and when it last fired, Enter shows
 * the fires of the picked one (`triggers.history`), `e` and `d` turn it on and off, `f` fires it now with a test event
 * (`triggers.runNow`), `p` previews that fire (`dryRun: true`: the same filter, dedup, rate-limit and loop checks, and the
 * trigger's action left unrun — in one press, since a dry run changes nothing) and `x` removes it — every change but the
 * preview after a second press. `triggers.run` is the long-lived supervisor a
 * terminal runs, so it is not offered here: the screen watches what the fire did, and the supervisor runs under
 * `notre serve` or `notre triggers run`.
 */

/** A trigger as the screen reads it: the source in its own words, whether it is on, and what it fired. */
const Listed = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  source: Schema.Struct({ type: Schema.String }),
  /** The source's own description (`every 30 minutes`, `PR astahmer/notrecode#12`). */
  summary: Schema.String,
  enabled: Schema.Boolean,
  fires: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Int),
  origin: Schema.String,
  file: Schema.NullOr(Schema.String),
})

/** One history row from `triggers.history`: why it fired, or why it did not. */
const Fired = Schema.Struct({
  at: Schema.Int,
  outcome: Schema.String,
  reason: Schema.String,
  event: Schema.Struct({ summary: Schema.String }),
})

/** What a row carries: the trigger its keys act on, and whether it is on already. */
const Row = Schema.Struct({ id: Schema.String, name: Schema.String, enabled: Schema.Boolean })

/** The row a fresh installation lists instead of an empty screen carries no trigger, so no key can act on it. */
const NO_TRIGGER = 'there is no trigger here yet: `notre triggers create <name>` names one'

const rowOf = (row: ScreenRow) => {
  if (row.key === 'empty') throw new Error(NO_TRIGGER)
  return ScreenSpecs.decode(Row, row.data)
}

const firesText = (fires: number, lastFiredAt: number | null, now: number): string =>
  fires === 0 || lastFiredAt === null
    ? 'never ran'
    : `${TextKit.plural({ count: fires, one: 'run' })} · last ${TextKit.age({ now, at: lastFiredAt, style: 'detail' })}`

const rows = (output: Schema.Json, _also?: Schema.Json, context: ScreenRowsContext = { now: WallClock.currentTimeMillis() }): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(Schema.Array(Listed), output)
  // No trigger at all: one row names both ways to make one, instead of an empty screen.
  if (listed.length === 0)
    return [
      {
        key: 'empty',
        label: 'No trigger yet',
        detail: 'notre triggers create names one; a thread schedules a wake-up with wake.me',
        section: 'enabled',
        data: {},
      },
    ]
  return listed.map(trigger => ({
    key: trigger.id,
    label: `${trigger.enabled ? '●' : '○'} ${trigger.name}`,
    detail: [
      activeSource(trigger),
      firesText(trigger.fires, trigger.lastFiredAt, context.now),
      ...(trigger.origin === 'file' ? [`from ${trigger.file ?? 'a config file'}`] : []),
    ].join(' · '),
    section: trigger.enabled ? 'enabled' : 'disabled',
    data: { id: trigger.id, name: trigger.name, enabled: trigger.enabled },
  }))
}

/** `timer · every 30 minutes`, or the source type alone when it describes nothing more than itself. */
const activeSource = (trigger: Schema.Schema.Type<typeof Listed>): string =>
  trigger.summary === '' || trigger.summary === trigger.source.type ? trigger.source.type : `${trigger.source.type} · ${trigger.summary}`

/** The fires, newest first, each with why it happened and what event it came from. */
const historyText = (output: Schema.Json): string => {
  const fires = ScreenSpecs.decode(Schema.Array(Fired), output)
  if (fires.length === 0) return 'nothing has run yet: press f to run it now — left alone, it runs when its source emits an event that the where filter admits'
  return fires
    .map(
      fire =>
        `${fire.outcome} · ${TextKit.age({ now: WallClock.currentTimeMillis(), at: fire.at, style: 'detail' })} · ${fire.reason}\n  ${fire.event.summary}`,
    )
    .join('\n')
}

/** What the test fire did: the outcome and the reason the pipeline recorded, or the action's own failure. */
const firedText = (output: Schema.Json): string => {
  const fire = ScreenSpecs.decode(Fired, output)
  return `${fire.outcome} · ${fire.reason}\n  ${fire.event.summary}`
}

/**
 * What a preview decided: the pipeline's outcome (`dryRun`, or the check that would stop it: `loop`, `rateLimited`) and
 * why, said as a preview so nobody reads it as a fire that ran the action.
 */
const previewText = (output: Schema.Json): string => {
  const fire = ScreenSpecs.decode(Fired, output)
  return `preview · ${fire.outcome} · ${fire.reason}\n  ${fire.event.summary}`
}

/** Every trigger with its source and last fire: Enter shows one history, e/d turn it on and off, f fires it, p previews it, x removes it. */
const triggersScreen: ScreenSpec = {
  id: 'triggers',
  title: 'Triggers',
  slash: 'triggers',
  load: { operation: 'triggers.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'History',
      operation: 'triggers.history',
      input: row => ({ id: rowOf(row).id, limit: 20 }),
      confirm: false,
      after: 'result',
      format: historyText,
    },
    {
      key: 'e',
      label: 'Enable',
      operation: 'triggers.enable',
      input: row => {
        const trigger = rowOf(row)
        if (trigger.enabled) throw new Error(`${trigger.name} is already enabled: press d to turn it off`)
        return { id: trigger.id }
      },
      confirm: true,
      after: 'reload',
    },
    {
      key: 'd',
      label: 'Disable',
      operation: 'triggers.disable',
      input: row => {
        const trigger = rowOf(row)
        if (!trigger.enabled) throw new Error(`${trigger.name} is already disabled: press e to turn it on`)
        return { id: trigger.id }
      },
      confirm: true,
      after: 'reload',
    },
    {
      key: 'f',
      label: 'Run now',
      operation: 'triggers.runNow',
      input: row => ({ id: rowOf(row).id }),
      confirm: true,
      after: 'result',
      format: firedText,
    },
    {
      key: 'p',
      label: 'Preview',
      operation: 'triggers.runNow',
      input: row => ({ id: rowOf(row).id, dryRun: true }),
      // A dry run changes nothing: it needs no second press, and the footer keeps the room for `x` Remove.
      confirm: false,
      after: 'result',
      format: previewText,
    },
    {
      key: 'x',
      label: 'Remove',
      operation: 'triggers.remove',
      input: row => ({ id: rowOf(row).id, confirm: true }),
      confirm: true,
      after: 'reload',
    },
  ],
}

export default triggersScreen
