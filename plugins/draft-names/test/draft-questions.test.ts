import { assert, describe, it } from '@effect/vitest'
import { type ThingMark, type ThingKind } from '../src/ui/draft-names.ts'
import { type DraftPickInput, pickQuestion } from '../src/ui/draft-questions.ts'

/** A mark of one kind at one place, with its name as the one option. Invented names only. */
const mark = (kind: ThingKind, start: number, label: string): ThingMark => ({
  kind,
  start,
  end: start + label.length,
  options: [{ kind, id: `${kind}:${label}`, label }],
  sure: false,
})
const file = (start: number, label: string) => mark('file', start, label)
const thread = (start: number, label: string) => mark('thread', start, label)
const keyOf = (item: ThingMark) => `${item.kind}:${item.options[0]?.label ?? ''}`

/** The default input: nothing asked, dismissed or answered, nobody pressed, the list read. */
const input = (over: Partial<DraftPickInput> & Pick<DraftPickInput, 'mode' | 'marks'>): DraftPickInput => ({
  asked: new Set(),
  dismissed: new Set(),
  answered: new Set(),
  requested: false,
  pending: false,
  continuing: () => false,
  keyOf,
  ...over,
})

describe('the names question: what the drawer shows', () => {
  const report = file(0, 'billing.ts')
  const totals = thread(20, 'Totals review')

  it('all: asks about the first file or thread by itself, one at a time, at most two a draft', () => {
    const first = pickQuestion(input({ mode: 'all', marks: [report, totals] }))
    assert.deepStrictEqual(first, { kind: 'question', mark: report, restart: false })

    const second = pickQuestion(input({ mode: 'all', marks: [report, totals], asked: new Set([keyOf(report)]) }))
    assert.deepStrictEqual(second, { kind: 'question', mark: report, restart: false })

    // Two asked and both closed: a third name is not asked by itself.
    const third = pickQuestion(
      input({
        mode: 'all',
        marks: [report, totals, file(40, 'orders.ts')],
        asked: new Set([keyOf(report), keyOf(totals)]),
        dismissed: new Set([keyOf(report), keyOf(totals)]),
      }),
    )
    assert.strictEqual(third.kind, 'nothing')
  })

  it('all: a dismissed name is never asked again, and nothing shows with no names', () => {
    const picked = pickQuestion(input({ mode: 'all', marks: [report, totals], dismissed: new Set([keyOf(report)]) }))
    assert.deepStrictEqual(picked, { kind: 'question', mark: totals, restart: false })
    assert.deepStrictEqual(pickQuestion(input({ mode: 'all', marks: [] })), { kind: 'nothing', status: false, restart: false })
  })

  it('files: a file asks by itself, a thread never does and only offers the quiet button', () => {
    const asked = pickQuestion(input({ mode: 'files', marks: [totals, report] }))
    assert.deepStrictEqual(asked, { kind: 'question', mark: report, restart: false })

    const threadOnly = pickQuestion(input({ mode: 'files', marks: [totals] }))
    assert.deepStrictEqual(threadOnly, { kind: 'button', restart: false })
  })

  it('files: no button when every thread was already answered, and nothing shows for a draft without names', () => {
    const answered = pickQuestion(input({ mode: 'files', marks: [totals], answered: new Set([keyOf(totals)]) }))
    assert.deepStrictEqual(answered, { kind: 'nothing', status: false, restart: false })
    assert.deepStrictEqual(pickQuestion(input({ mode: 'files', marks: [] })), { kind: 'nothing', status: false, restart: false })
  })

  it('files: a press asks about the threads in turn, and says so when none is left', () => {
    const pressed = pickQuestion(input({ mode: 'files', marks: [totals], requested: true }))
    assert.deepStrictEqual(pressed, { kind: 'question', mark: totals, restart: false })

    const none = pickQuestion(input({ mode: 'files', marks: [totals], requested: true, answered: new Set([keyOf(totals)]) }))
    assert.deepStrictEqual(none, { kind: 'nothing', status: true, restart: false })
  })

  it('press: a button over any draft, and nothing asks until the press', () => {
    assert.deepStrictEqual(pickQuestion(input({ mode: 'press', marks: [report] })), { kind: 'button', restart: false })
    assert.deepStrictEqual(pickQuestion(input({ mode: 'press', marks: [] })), { kind: 'button', restart: false })
  })

  it('press: a press walks the names in turn, then starts over once every name was answered', () => {
    const first = pickQuestion(input({ mode: 'press', marks: [report, totals], requested: true }))
    assert.deepStrictEqual(first, { kind: 'question', mark: report, restart: false })

    const again = pickQuestion(input({ mode: 'press', marks: [report, totals], requested: true, answered: new Set([keyOf(report)]) }))
    assert.deepStrictEqual(again, { kind: 'question', mark: totals, restart: false })

    const restarted = pickQuestion(input({ mode: 'press', marks: [report, totals], requested: true, answered: new Set([keyOf(report), keyOf(totals)]) }))
    assert.deepStrictEqual(restarted, { kind: 'question', mark: report, restart: true })
  })

  it('press: while the names are still read, a press with all answered waits instead of starting over', () => {
    const waiting = pickQuestion(input({ mode: 'press', marks: [report], requested: true, answered: new Set([keyOf(report)]), pending: true }))
    assert.deepStrictEqual(waiting, { kind: 'nothing', status: true, restart: false })
  })
})
