import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Subscriptions screen (work order RR20, the TUI half of VISION 5.27): the turn-end notifications of the open thread, both
 * directions — the threads it hears under `hears`, the threads hearing it under `heard by` — each with whether it wakes
 * its subscriber. Until now those watches were only a table: a person could stop one with `threads.unsubscribe` from the
 * CLI, and could not see the rest at all.
 *
 * `m` mutes or unmutes the picked pair (`threads.mute`) and reloads, so the row flips to the state it is in now: a muted
 * watch keeps recording each turn's notice in its thread and starts no turn to read it. `x` is the destructive one and
 * asks for a second press, because an unsubscribed pair is gone — the screen's own confirmation, not a person's approval.
 */

/** One recorded subscription as `threads.subscriptions` answers it; the title is null when that thread is gone. */
const Entry = Schema.Struct({
  thread: Schema.String,
  title: Schema.NullOr(Schema.String),
  muted: Schema.Boolean,
  origin: Schema.String,
  since: Schema.Int,
})
type Entry = Schema.Schema.Type<typeof Entry>

const Subscriptions = Schema.Struct({ thread: Schema.String, watching: Schema.Array(Entry), watchers: Schema.Array(Entry) })

/** What a row's keys read: the pair, and whether it currently wakes its subscriber. */
const RowKey = Schema.Struct({ subscriber: Schema.String, target: Schema.String, muted: Schema.Boolean })

const RemovalResult = Schema.Struct({ removed: Schema.Boolean })

/** A thread's name as the row shows it: its title, or its id when it was never named or is gone. */
const nameOf = (entry: Entry) => entry.title ?? entry.thread

/** How and when the pair was recorded: the two facts that tell a creator's watch from one that was asked for. */
const originOf = (entry: Entry) => `${entry.origin} · ${new Date(entry.since).toISOString().slice(0, 10)}`

/**
 * One row per subscription under the direction it belongs to. The direction is the section, not the label, so a narrow
 * terminal still shows the thread and its state: Tab moves from what this thread hears to who hears it.
 */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const subscriptions = ScreenSpecs.decode(Subscriptions, output)
  if (subscriptions.watching.length === 0 && subscriptions.watchers.length === 0)
    return [
      {
        key: 'empty',
        label: 'Nothing subscribed',
        detail: 'a thread an agent creates, or asks to watch with messages.send { "watch": true }, is listed here',
        data: {},
      },
    ]
  return [
    ...subscriptions.watching.map(entry => ({
      key: `hears:${entry.thread}`,
      label: `${entry.muted ? '◌' : '◉'} ${nameOf(entry)}`,
      detail: `${entry.muted ? 'quiet: recorded, not woken' : 'wakes this thread'} · ${originOf(entry)}`,
      section: 'hears',
      data: { subscriber: subscriptions.thread, target: entry.thread, muted: entry.muted },
    })),
    ...subscriptions.watchers.map(entry => ({
      key: `heard-by:${entry.thread}`,
      label: `${entry.muted ? '◌' : '◎'} ${nameOf(entry)}`,
      detail: `${entry.muted ? 'quiet: recorded, not woken' : 'wakes it'} · ${originOf(entry)}`,
      section: 'heard by',
      data: { subscriber: entry.thread, target: subscriptions.thread, muted: entry.muted },
    })),
  ]
}

const removedResult = (output: Schema.Json): string => {
  const { removed } = ScreenSpecs.decode(RemovalResult, output)
  return removed ? 'the subscription is gone: neither thread is told about the other’s turns.' : 'nothing changed: that thread was not watching this one.'
}

/** Neither key acts on the placeholder row, which names what fills the screen instead of doing nothing silently. */
const pairOf = (row: ScreenRow) => {
  if (row.key === 'empty') throw new Error('this thread has no subscription yet: an agent creates one, or asks to watch with messages.send { "watch": true }')
  return ScreenSpecs.decode(RowKey, row.data)
}

/** The subscriptions of the open thread: `m` flips the mute on the picked pair, `x` stops it after a second press. */
const subscriptionsScreen: ScreenSpec = {
  id: 'subscriptions',
  title: 'Subscriptions',
  slash: 'subscriptions',
  load: { operation: 'threads.subscriptions', input: context => (context.thread === null ? {} : { thread: context.thread }) },
  rows,
  actions: [
    {
      key: 'm',
      label: 'Mute or unmute',
      operation: 'threads.mute',
      input: row => {
        const pair = pairOf(row)
        return { thread: pair.subscriber, target: pair.target, muted: !pair.muted }
      },
      confirm: false,
      after: 'reload',
    },
    {
      key: 'x',
      label: 'Unsubscribe',
      operation: 'threads.unsubscribe',
      input: row => {
        const pair = pairOf(row)
        return { threadId: pair.target, subscriberThreadId: pair.subscriber }
      },
      confirm: true,
      after: 'result',
      format: removedResult,
    },
  ],
}

export default subscriptionsScreen
