import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Purge screen (VISION 16.33, the TUI half): the archived threads old enough to delete for good, and the one key that
 * deletes the row it names. `threads.deletable` is the seam the web panel, `notre threads deletable` and this screen all
 * read, so a row here says exactly what the preview says, and `d` hands `threads.delete` the ids of the rows it was asked
 * about, with `confirm: true` — without it the operation only previews.
 *
 * One row per thread, oldest archived first: its title (its id when the title is empty), how many messages go with it,
 * and the day it archived, which is what makes it old enough. The read answers one page (two hundred by default) and
 * says whether it stopped short; a cut page is not printed as a row, because the only key here purges rather than turns
 * the page, and `notre threads deletable` prints the rest. With nothing past the window, the one row says a thread shows
 * up thirty days after it is archived: emptying the screen is a wait, never a command.
 *
 * `d` is `confirm` and `human` both. A purge cannot be undone: archives, runs, workspaces and memory notes that name the
 * thread stay, its messages and search entries do not, so the first press arms the key and the second runs it, and
 * `tui.screen.act` refuses it to a driver that is not the person at the terminal. There is no key that purges all of
 * them: each row is one thread, and the second press names it.
 */

/** The fields a row reads off `threads.deletable`, which answers the whole thread; nothing else is decoded. */
const PurgeableThread = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String, title: Schema.String, archivedAt: Schema.NullOr(Schema.Int) }),
  messages: Schema.Int,
  forks: Schema.Int,
})

const Purgeable = Schema.Struct({ threads: Schema.Array(PurgeableThread), warning: Schema.optionalKey(Schema.String) })

type PurgeableThread = typeof PurgeableThread.Type

/** The key of the row that reports nothing to purge: a uuid-shaped thread id cannot collide with it. */
const nothing = 'nothing'

/** `2026-11-20` in UTC: one day for every reader, as the web panel and `notre threads deletable` print it. */
const day = (at: number): string => new Date(at).toISOString().slice(0, 10)

/** What a row says: the messages a purge would delete with the thread, the forks that keep what they show, and the day it archived. */
const detailOf = (entry: PurgeableThread, losing: boolean) =>
  `${entry.messages} message(s)${entry.forks === 0 ? '' : ` · ${entry.forks} fork(s) keep what they show${losing ? ', not the texts of mentioned files (the agent loop is off)' : ''}`} · archived ${entry.thread.archivedAt === null ? 'at an unread time' : day(entry.thread.archivedAt)}`

/** What a row's key reads: the thread this row purges. */
const RowKey = Schema.Struct({ thread: Schema.String })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const { threads, warning } = ScreenSpecs.decode(Purgeable, output)
  // Nothing past the window: the one row says what makes a thread appear, instead of a command that would purge nothing.
  if (threads.length === 0)
    return [
      {
        key: nothing,
        label: 'No archived thread is old enough to delete',
        detail: 'a thread shows here 30 days after it is archived',
        data: { thread: nothing },
      },
    ]
  return threads.map(entry => ({
    key: entry.thread.id,
    label: entry.thread.title.trim() === '' ? entry.thread.id : entry.thread.title,
    detail: detailOf(entry, warning !== undefined),
    data: { thread: entry.thread.id },
  }))
}

/** What `d` hands `threads.delete`: the one thread on the row, and the opt-in the operation requires to delete anything. */
const purgeInput = (row: ScreenRow) => {
  const { thread } = keyOf(row)
  if (thread === nothing) throw new Error('no archived thread is old enough to delete yet: a thread shows here 30 days after it is archived')
  return { threads: [thread], confirm: true }
}

/** The archived threads a purge would delete, and `d` on one of them: irreversible, so it asks a second press. */
const purgeScreen: ScreenSpec = {
  id: 'purge',
  title: 'Delete',
  slash: 'purge',
  load: { operation: 'threads.deletable', input: () => ({}) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'threads.deletable'),
  rows,
  actions: [
    {
      key: 'd',
      label: 'Delete',
      operation: 'threads.delete',
      input: purgeInput,
      // The first press arms the key with the row on screen, the second deletes the thread and everything it holds.
      confirm: true,
      // A person at the terminal takes it: an agent is refused `threads.delete` through `tui.screen.act`.
      human: true,
      after: 'reload',
    },
  ],
}

export default purgeScreen
