import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { PreviewRow } from '../src/preview.ts'
import { previewItems } from '../src/preview.ts'

// The rows a board read returns for one project (`workstream.board`): an item's `body` holds its indented lines, trimmed.
const rows: ReadonlyArray<PreviewRow> = [
  {
    id: 'aaaa0001',
    kind: 'item',
    state: 'open',
    text: 'Private note',
    body: 'Public title: Keyboard navigation\nPublic text: Move focus back.\nOther notes stay here.',
  },
  { id: 'bbbb0002', kind: 'item', state: 'open', text: 'Second', body: 'Public title: Search\nPublic text: Keep filters.' },
  { id: 'cccc0003', kind: 'item', state: 'done', text: 'Finished', body: 'Public title: Done\nPublic text: Already finished.' },
  { id: 'dddd0004', kind: 'item', state: 'open', text: 'Security', body: 'Public title: Login\nPublic text: Update accounts.' },
  { id: 'eeee0005', kind: 'ask', state: 'open', text: 'Someone asked' },
]

it.effect('selects only explicit public fields and refuses ambiguous or ineligible work', () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* previewItems(rows, []), [])
    assert.deepEqual(yield* previewItems(rows, ['aaaa0001', 'bbbb0002']), [
      { id: 'aaaa0001', title: 'Keyboard navigation', text: 'Move focus back.' },
      { id: 'bbbb0002', title: 'Search', text: 'Keep filters.' },
    ])
    for (const ids of [['cccc0003'], ['dddd0004'], ['eeee0005'], ['aaaa0001', 'aaaa0001'], ['zzzz9999']])
      assert.isTrue(yield* Effect.isFailure(previewItems(rows, ids)))
    // The same task twice on the board (one project read twice) is refused.
    assert.isTrue(yield* Effect.isFailure(previewItems([...rows, rows[0]!], ['aaaa0001'])))
  }),
)
