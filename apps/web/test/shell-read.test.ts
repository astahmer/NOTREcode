import { assert, describe, it } from '@effect/vitest'
import { ShellRead } from '../src/web/shell/shell-read.ts'

/**
 * What the shell reads from its Model (`shell-read.ts`), the decisions its view takes on the first paint: nothing here waits
 * for a read, so a panel's box is where the next frame finds it.
 */
describe('what the shell reads from its model', () => {
  it("takes the context column's place from this device's fold, before any card answers", () => {
    // `null` is "as the pane's width says": a wide pane draws the column, a narrow one its strip (the panel's container query).
    assert.strictEqual(ShellRead.contextColumnPlace({ open: null, width: null, cards: {} }), 'column')
    assert.strictEqual(ShellRead.contextColumnPlace({ open: true, width: null, cards: { 'host-open.where': { open: false, attention: null } } }), 'column')
    assert.strictEqual(ShellRead.contextColumnPlace({ open: false, width: null, cards: {} }), 'folded')
  })
})
