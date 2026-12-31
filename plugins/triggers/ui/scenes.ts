import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The TUI Triggers screen's scenes (`plugins/triggers/src/tui/triggers.ts`, plans/sandbox.md chunk A): no trigger yet, the
 * read still in flight, a read that failed, and two triggers — one enabled that fired, one disabled that a config file
 * declares — which the screen lists with their source, their fires and their origin.
 *
 * A moment in a capture never moves: `ago` reads `lastFiredAt` against the wall clock, and it clamps a stamp in the future
 * to `now`, so the fired trigger names a fixed instant far enough ahead that the row keeps saying `now` on every run.
 *
 * The `triggers-chip` scene is the web chip a message draws for a trigger id (`src/ui/trigger-chip.ts`): `triggers.get`
 * answers the nightly trigger, so the id reads as its name.
 */

/** Fixed provenance: neither `createdAt` nor `updatedAt` reaches a row. */
const created = 1_764_000_000_000

/** Far enough ahead that `ago` clamps it to `now` for as long as this capture is read: the row never counts minutes. */
const justNow = 4_000_000_000_000

const rateLimit = { max: 30, perSeconds: 3600 }

/** The thread the reminders belong to, open again after it was archived. */
const openThread = {
  id: 't1',
  title: 'Fix the settings form validation',
  project: '/Users/me/dev/notrecode',
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: created,
  updatedAt: created,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
}

/** One trigger as `triggers.list` sends it: the source in its own words, and what it fired. */
const trigger = (input: {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly summary: string
  readonly enabled: boolean
  readonly fires: number
  readonly lastFiredAt: number | null
  readonly file: string | null
  readonly message?: string
  readonly title?: string
  readonly nextAt?: number | null
  readonly nextText?: string | null
}) => ({
  id: input.id,
  name: input.name,
  source: { type: input.type, config: {} },
  where: [],
  action:
    input.message === undefined
      ? { _tag: 'Wake' as const, threadId: 'thr-nightly' }
      : { _tag: 'Wake' as const, threadId: 'thr-nightly', message: input.message },
  dedupKey: null,
  rateLimit,
  onMissed: 'latest' as const,
  once: false,
  enabled: input.enabled,
  origin: input.file === null ? ('api' as const) : ('file' as const),
  file: input.file,
  createdBy: 'local',
  createdAt: created,
  updatedAt: created,
  summary: input.summary,
  fires: input.fires,
  lastFiredAt: input.lastFiredAt,
  title: input.title ?? input.message ?? input.name,
  nextAt: input.nextAt ?? null,
  nextText: input.nextText ?? null,
  problem: null,
})

const listed = [
  trigger({
    id: 'trg-nightly',
    name: 'nightly sweep',
    type: 'timer',
    summary: 'every 60 minutes',
    enabled: true,
    fires: 3,
    lastFiredAt: justNow,
    file: null,
  }),
  trigger({
    id: 'trg-pr',
    name: 'pr review',
    type: 'github.pr',
    summary: 'Pull request astahmer/notrecode#12',
    enabled: false,
    fires: 0,
    lastFiredAt: null,
    file: '~/.notrecode/triggers.json',
  }),
]

/** What `triggers.get` answers for the id a message names: the chip reads its name and whether it is on. */
const chipTrigger = trigger({
  id: 'trg_ae18f58e',
  name: 'nightly sweep',
  type: 'timer',
  summary: 'every 60 minutes',
  enabled: true,
  fires: 3,
  lastFiredAt: justNow,
  file: null,
})

/** What `triggers.list { threadId }` answers for one thread's automations above its composer. */
const armed = [
  trigger({
    id: 'trg-remind',
    name: 'wake thr on timer 30m',
    message: 'Check the deploy',
    title: 'Check the deploy',
    type: 'timer',
    summary: 'after 30 minutes',
    enabled: true,
    fires: 0,
    lastFiredAt: null,
    file: null,
    nextAt: created + 30 * 60_000,
    nextText: 'in 30m',
  }),
  trigger({
    id: 'trg-hourly',
    name: 'Hourly check',
    title: 'Hourly check',
    type: 'timer',
    summary: 'every 60 minutes',
    enabled: true,
    fires: 3,
    lastFiredAt: justNow,
    file: null,
    nextAt: justNow + 60 * 60_000,
    nextText: 'in 1h',
  }),
].map(armedTrigger => ({ ...armedTrigger, action: { ...armedTrigger.action, threadId: 't1' } }))

/** The same automations after the thread was archived: off, until somebody turns them on again. */
const offByArchive = armed.map(trigger => ({ ...trigger, enabled: false, offBy: 'archive', nextAt: null, nextText: null }))

/** The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id. */
const lease = {
  ok: true as const,
  output: {
    _tag: 'Opened' as const,
    pairing: '33333333-4444-5555-6666-777777777777',
    expiresAt: created + 300_000,
    participant: 'owner',
  },
}

export default defineScenes({
  plugin: 'triggers',
  scenes: [
    {
      id: 'triggers-empty',
      label: 'No trigger yet: the row names both ways to make one',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'triggers.list', reply: { ok: true, output: [] } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'triggers-loading',
      label: 'Reading the triggers',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'triggers-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'triggers.list', reply: { ok: false, error: 'TriggersStorageFailure: database is locked — check the SQLite file' } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'triggers-populated',
      label: 'One enabled trigger that ran, and one disabled trigger a config file declares',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'triggers.list', reply: { ok: true, output: listed } },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'triggers-reminders-populated',
      label: "The thread's triggers above its composer: a reminder in 30 minutes and an hourly one that ran three times",
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'triggers.list', reply: { ok: true, output: armed } }],
    },
    {
      id: 'triggers-reminders-error',
      label: "The thread's triggers could not be read: nothing is shown above the composer",
      state: 'error',
      viewport: 'desktop',
      drawsNothing: 'with no automation read yet there is no row to call out of date',
      fixtures: [{ operation: 'triggers.list', reply: { ok: false, error: 'TriggersStorageFailure: database is locked — check the SQLite file' } }],
    },
    {
      id: 'triggers-reminders-phone',
      label: "The thread's triggers on a phone",
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'triggers.list', reply: { ok: true, output: armed } }],
    },
    {
      id: 'triggers-reminders-restored',
      label: 'A restored thread offers back the triggers that archiving disabled',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'triggers.list', reply: { ok: true, output: offByArchive } },
        { operation: 'threads.get', reply: { ok: true, output: openThread } },
      ],
    },
    {
      id: 'triggers-reminders-restored-phone',
      label: 'A restored thread offers its triggers back on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'triggers.list', reply: { ok: true, output: offByArchive } },
        { operation: 'threads.get', reply: { ok: true, output: openThread } },
      ],
    },
    {
      id: 'triggers-chip',
      label: 'A trigger id in a message, drawn as a chip with its name',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'triggers.get', reply: { ok: true, output: chipTrigger } }],
    },
  ],
})
