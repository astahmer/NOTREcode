import { assert, describe, it } from '@effect/vitest'
import memoryScreen from '../src/tui/memory.ts'

/**
 * The Memory screen's order (`plugins/memory/src/tui/memory.ts`): the scope, then the newest note first, then — for two
 * notes that carry the same millisecond, which a page of them written in one turn does — the text, descending, the order
 * `memory.list` answers in (`plugins/memory/src/store.ts`: `ORDER BY created_at DESC, text DESC, id DESC`).
 *
 * The tie is the screen's own rule, so the frame never depends on the order the operation happened to answer in, nor on
 * a note's id (which is random): the same two notes in either order draw the same two rows.
 */

const at = 1_764_000_000_000

/** One note as `memory.list` sends it, the fields the screen decodes. */
const note = (input: { readonly id: string; readonly text: string; readonly createdAt: number; readonly scope?: string }) => ({
  id: input.id,
  scope: input.scope ?? 'project',
  kind: 'project',
  text: input.text,
  tags: [],
  project: 'notrecode',
  thread: null,
  redactions: 0,
  createdAt: input.createdAt,
})

const antislop = note({ id: 'note-antislop', text: 'Never reach for `as unknown as`.', createdAt: at })
const reference = note({ id: 'note-reference', text: 'The Effect 4.1 reference checkout is ~/.references/effect-4.1.0.', createdAt: at })

/** What the frame draws, in order: the labels of the note rows, without the Review hint the list ends with. */
const labels = (output: ReadonlyArray<ReturnType<typeof note>>) =>
  memoryScreen
    .rows(output)
    .map(row => row.label)
    .filter(label => label.startsWith('◇ '))

describe('the Memory screen orders a tie on the millisecond by the text, descending', () => {
  it('the newer text first, whichever order the list answered in', () => {
    // `T` sorts after `N`, so the same descending rule `memory.list` uses puts the Effect note first.
    const drawn = ['◇ The Effect 4.1 reference checkout is ~/.references/effect-4.1.0.', '◇ Never reach for `as unknown as`.']
    assert.deepStrictEqual(labels([antislop, reference]), drawn, 'listed oldest text first')
    assert.deepStrictEqual(labels([reference, antislop]), drawn, 'listed newest text first')
  })

  it('the newest note first once their milliseconds differ', () => {
    const older = note({ id: 'note-older', text: 'An older note in the same scope.', createdAt: at - 60_000 })
    assert.deepStrictEqual(
      labels([older, antislop]),
      ['◇ Never reach for `as unknown as`.', '◇ An older note in the same scope.'],
      'a minute decides it before the text does',
    )
  })
})
