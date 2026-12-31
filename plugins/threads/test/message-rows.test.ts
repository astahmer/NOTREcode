import { assert, describe, it } from '@effect/vitest'
import type { TurnSummary, TurnWork } from '../src/contracts.ts'
import { LongWork } from '../src/ui/long-work.ts'
import { MessageRows, type TurnsRead } from '../src/ui/message-rows.ts'

/**
 * The Messages list's rows: a person's messages newest first, a day heading where the reader's day changes, and a row for
 * the work after a message when it went on for half an hour or more.
 */

const minute = 60_000

/** A clock on the reader's own day, so the headings do not depend on the machine's zone. */
const on = (day: number, hour: number, minutes = 0) => new Date(2026, 11, day, hour, minutes).getTime()

const turn = (name: string, seq: number, at: number, work: Partial<TurnWork> | null = null, more: Partial<TurnSummary> = {}): TurnSummary => ({
  seq,
  at,
  label: `Ask ${name}`,
  preview: `Answer ${name}`,
  state: 'answered',
  failed: false,
  question: false,
  work: work === null ? null : { seq: seq + 1, until: at + minute, messages: 1, failures: 0, edits: 0, last: '', ...work },
  ...more,
})

const names = (turns: ReadonlyArray<TurnSummary>) =>
  MessageRows.of({ turns, failedLatest: false }).map(row => (row._tag === 'Day' ? new Date(row.at).getDate() : row.key))

describe('the Messages list', () => {
  it('names other writers from visible profiles, keeping unknown IDs and leaving unattributed turns alone', () => {
    const profiles = { local: { name: 'Robin' }, guest: { name: 'Bea' }, blank: { name: ' ' } }
    assert.strictEqual(MessageRows.author('guest', 'local', profiles), 'Bea')
    assert.strictEqual(MessageRows.author('unknown', 'local', profiles), 'unknown')
    assert.strictEqual(MessageRows.author('blank', 'local', profiles), 'blank')
    assert.strictEqual(MessageRows.author('guest', 'local', undefined), 'guest')
    assert.isUndefined(MessageRows.author('local', 'local', profiles))
    assert.isUndefined(MessageRows.author(undefined, 'local', profiles))
  })

  it('reads newest first, under the day each row belongs to', () => {
    assert.deepStrictEqual(names([turn('a', 1, on(22, 20)), turn('b', 3, on(22, 21)), turn('c', 5, on(23, 9))]), [23, '5', 22, '3', '1'])
  })

  it('shows a night of agents’ work as its own row, on the day it ended', () => {
    const turns = [turn('late', 1, on(22, 23, 50), { seq: 4900, until: on(23, 10, 22), messages: 4899, failures: 12, edits: 30, last: 'Landed' })]
    assert.deepStrictEqual(names(turns), [23, 'work:1', 22, '1'])
    const work = MessageRows.of({ turns, failedLatest: false }).find(row => row._tag === 'Work')
    assert.deepStrictEqual(
      [work?.seq, work?.from, work?.to, work?.messages, work?.failures, work?.edits, work?.last],
      [4900, on(22, 23, 50), on(23, 10, 22), 4899, 12, 30, 'Landed'],
    )
  })

  it('leaves an answer under half an hour to its message’s own row', () => {
    const at = on(22, 9)
    assert.deepStrictEqual(names([turn('a', 1, at, { until: at + 30 * minute - 1 })]), [22, '1'])
    assert.deepStrictEqual(names([turn('a', 1, at, { until: at + 30 * minute })]), [22, 'work:1', '1'])
  })

  it('marks the newest message failed when its run failed, and none for a tool call that went wrong', () => {
    const rows = MessageRows.of({ turns: [turn('a', 1, on(22, 9), null, { failed: true }), turn('b', 3, on(22, 10))], failedLatest: true })
    assert.deepStrictEqual(
      rows.flatMap(row => (row._tag === 'Message' ? [[row.key, row.failed]] : [])),
      [
        ['3', true],
        ['1', false],
      ],
    )
  })

  it('opens on the message the reader is under, else on the newest', () => {
    const rows = MessageRows.of({ turns: [turn('a', 1, on(22, 9)), turn('b', 10, on(22, 10)), turn('c', 20, on(22, 11))], failedLatest: false })
    assert.strictEqual(MessageRows.at(rows, null), '20')
    assert.strictEqual(MessageRows.at(rows, 15), '10')
    assert.strictEqual(MessageRows.at(rows, 10), '10')
    assert.strictEqual(MessageRows.at(rows, 0), '20', 'above the first message there is none to be under')
    assert.strictEqual(MessageRows.at([], null), '')
  })

  it('steps over the day headings and stops at both ends', () => {
    const rows = MessageRows.of({ turns: [turn('a', 1, on(22, 9)), turn('b', 3, on(23, 9))], failedLatest: false })
    assert.strictEqual(MessageRows.step(rows, '3', 'ArrowDown'), '1')
    assert.strictEqual(MessageRows.step(rows, '1', 'ArrowDown'), '1')
    assert.strictEqual(MessageRows.step(rows, '3', 'ArrowUp'), '3')
    assert.strictEqual(MessageRows.step(rows, '3', 'End'), '1')
    assert.strictEqual(MessageRows.step(rows, '1', 'Home'), '3')
    assert.strictEqual(MessageRows.step(rows, '', 'ArrowDown'), '3', 'no row yet: the first')
  })

  it('narrows to the rows that hold every word, each under its day, and leaves none for words nobody wrote', () => {
    const turns = [
      turn('a', 1, on(22, 9), null, { label: 'Fix the basket', preview: 'It is stored now' }),
      turn('b', 3, on(22, 10), { until: on(23, 8), last: 'The basket is tested' }, { label: 'Go on', preview: 'Yes' }),
      turn('c', 5, on(23, 9), null, { label: 'Thanks', preview: 'You are welcome' }),
    ]
    const rows = MessageRows.of({ turns, failedLatest: false })
    const found = (query: string) => MessageRows.matching(rows, query).map(row => (row._tag === 'Day' ? new Date(row.at).getDate() : row.key))
    assert.deepStrictEqual(
      found('  '),
      rows.map(row => (row._tag === 'Day' ? new Date(row.at).getDate() : row.key)),
    )
    assert.deepStrictEqual(found('BASKET'), [23, 'work:3', 22, '1'])
    assert.deepStrictEqual(found('stored basket'), [22, '1'], 'the words count in any order, over the message and its answer')
    assert.deepStrictEqual(found('zebra'), [])
  })

  it('cuts a text where the words are, whatever signs they hold', () => {
    assert.deepStrictEqual(MessageRows.marked('Is (a) A?', '(a)'), [
      { text: 'Is ', hit: false },
      { text: '(a)', hit: true },
      { text: ' A?', hit: false },
    ])
    assert.deepStrictEqual(MessageRows.marked('Plain', ''), [{ text: 'Plain', hit: false }])
  })

  it('says why it has no rows: still reading, a failed read, older messages still to come, an empty thread, or words nobody wrote', () => {
    const none = (read: TurnsRead, turns = 0, query = '') => MessageRows.none({ query, read, turns })
    assert.deepStrictEqual(
      [none('reading'), none('missed'), none('done'), none('done', 3, ' cake '), none('reading', 3, 'cake'), none('partial'), none('partial', 3, 'cake')],
      [
        'Reading your messages…',
        'Your messages could not be read. Reload the page to try again.',
        'You have not written in this thread yet.',
        'No message has “cake”.',
        'No message has “cake”.',
        'Older messages are still being added.',
        'No message has “cake” yet. Older messages are still being added.',
      ],
    )
  })

  it('says how long the agent worked in words', () => {
    const cases = [
      [45, '45 minutes'],
      [60, '1 hour'],
      [130, '2 hours 10 minutes'],
      [600, '10 hours'],
      [640, '11 hours'],
    ] as const
    for (const [minutes, words] of cases) assert.strictEqual(LongWork.worked(minutes * minute), words)
  })
})
