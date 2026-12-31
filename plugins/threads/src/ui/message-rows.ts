import { Schema } from 'effect'
import type { TurnSummary } from '../contracts.ts'
import { LongWork } from './long-work.ts'

/**
 * The rows of a thread's Messages list, as data: the person's own messages, newest first, and between two of them what the
 * agents did when that went on for a while. Apart from `message-list-component.ts`, which loads with its first open.
 *
 * What this took: Slack's Unreads and iTerm2's prompt marks jump by what a person said, not by every line; GitHub's
 * "42 hidden items" row says what a long stretch holds instead of leaving a gap; YouTube's transcript opens at the line
 * being played.
 */
export const MessageRow = Schema.Union([
  /** The day the rows under it belong to. */
  Schema.TaggedStruct('Day', { key: Schema.String, at: Schema.Number }),
  /** A message the person sent. */
  Schema.TaggedStruct('Message', {
    key: Schema.String,
    seq: Schema.Number,
    at: Schema.Number,
    title: Schema.String,
    preview: Schema.String,
    failed: Schema.Boolean,
    question: Schema.Boolean,
  }),
  /** The work that went on after the message under it: a press lands on its last words. */
  Schema.TaggedStruct('Work', {
    key: Schema.String,
    seq: Schema.Number,
    from: Schema.Number,
    to: Schema.Number,
    messages: Schema.Number,
    failures: Schema.Number,
    edits: Schema.Number,
    last: Schema.String,
  }),
])
export type MessageRow = typeof MessageRow.Type

/** Where the read of the thread's turns stands: on its way, failed, here while the server still adds older ones, or here whole. */
export const TurnsRead = Schema.Literals(['reading', 'missed', 'partial', 'done'])
export type TurnsRead = typeof TurnsRead.Type

const wordsOf = (row: MessageRow): string => {
  if (row._tag === 'Day') return ''
  return row._tag === 'Work' ? row.last : `${row.title}\n${row.preview}`
}

/** The Messages list's pure logic. */
export class MessageRows {
  static readonly author = (
    by: string | undefined,
    reader: string | undefined,
    names: Readonly<Record<string, { readonly name: string }>> | undefined,
  ): string | undefined => {
    if (!by || by === reader) return undefined
    return names && Object.hasOwn(names, by) ? names[by]?.name.trim() || by : by
  }

  /** The rows whose words hold every word of `query`, each under its day; every row for an empty one. */
  static readonly matching = (rows: ReadonlyArray<MessageRow>, query: string): ReadonlyArray<MessageRow> => {
    const wanted = query
      .toLowerCase()
      .split(/\s+/u)
      .filter(word => word !== '')
    if (wanted.length === 0) return rows
    const found = rows.filter(row => row._tag === 'Day' || wanted.every(word => wordsOf(row).toLowerCase().includes(word)))
    return found.filter((row, index) => row._tag !== 'Day' || (found[index + 1] ?? row)._tag !== 'Day')
  }

  /** `text` cut where `query`'s words are, for a mark on each. */
  static readonly marked = (text: string, query: string): ReadonlyArray<{ readonly text: string; readonly hit: boolean }> => {
    const wanted = query
      .split(/\s+/u)
      .filter(word => word !== '')
      .map(word => word.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`))
    if (wanted.length === 0) return [{ text, hit: false }]
    // One capture group: every second piece is a hit.
    return text.split(new RegExp(`(${wanted.join('|')})`, 'giu')).flatMap((piece, index) => (piece === '' ? [] : [{ text: piece, hit: index % 2 === 1 }]))
  }

  /**
   * The rows for these turns (oldest first, as `threads.turns` reads them), newest first. `failedLatest` marks the newest
   * turn when the run that answers it failed, which the turns read cannot know.
   */
  static readonly of = (input: { readonly turns: ReadonlyArray<TurnSummary>; readonly failedLatest: boolean }): ReadonlyArray<MessageRow> => {
    const rows: Array<MessageRow> = []
    let day = ''
    const push = (at: number, row: MessageRow) => {
      const next = new Date(at).toDateString()
      if (next !== day) rows.push({ _tag: 'Day', key: `day:${next}`, at })
      day = next
      rows.push(row)
    }
    for (const [back, turn] of input.turns.toReversed().entries()) {
      const work = LongWork.of(turn)
      if (work !== null)
        push(work.until, {
          _tag: 'Work',
          key: `work:${String(turn.seq)}`,
          seq: work.seq,
          from: turn.at,
          to: work.until,
          messages: work.messages,
          failures: work.failures,
          edits: work.edits,
          last: work.last,
        })
      push(turn.at, {
        _tag: 'Message',
        key: String(turn.seq),
        seq: turn.seq,
        at: turn.at,
        title: turn.label,
        preview: turn.preview,
        // Not `turn.failed`: one tool call that went wrong on the way is no failed answer, and most long turns hold one.
        failed: back === 0 && input.failedLatest,
        question: turn.question,
      })
    }
    return rows
  }

  /** What a list says while the server still works out the thread's older turns. */
  static readonly adding = 'Older messages are still being added.'

  /** What a list without rows says: which of a read on its way, a failed one, one not whole yet, an empty thread and words nobody wrote it is. */
  static readonly none = (input: { readonly query: string; readonly read: TurnsRead; readonly turns: number }): string => {
    const none = input.turns > 0 ? `No message has “${input.query.trim()}”` : ''
    if (input.read === 'partial') return none === '' ? MessageRows.adding : `${none} yet. ${MessageRows.adding}`
    if (none !== '') return `${none}.`
    if (input.read === 'reading') return 'Reading your messages…'
    return input.read === 'missed' ? 'Your messages could not be read. Reload the page to try again.' : 'You have not written in this thread yet.'
  }

  /** The row a list opens on: the message the reader is under (`seq` of the row at the top of the pane), else the newest. */
  static readonly at = (rows: ReadonlyArray<MessageRow>, seq: number | null): string => {
    const messages = rows.filter(row => row._tag === 'Message')
    return ((seq === null ? undefined : messages.find(row => row.seq <= seq)) ?? messages[0])?.key ?? ''
  }

  /** The row a key moves to from `active`, past the day headings; the same row at either end. */
  static readonly step = (rows: ReadonlyArray<MessageRow>, active: string, key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'): string => {
    const keys = rows.filter(row => row._tag !== 'Day').map(row => row.key)
    const at = keys.indexOf(active)
    const last = keys.length - 1
    const next = { ArrowDown: Math.min(at + 1, last), ArrowUp: Math.max(at - 1, 0), Home: 0, End: last }[key]
    return keys[next] ?? ''
  }
}
