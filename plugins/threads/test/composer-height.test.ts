import { assert, describe, it } from '@effect/vitest'
import { ComposerHeight } from '../src/ui/composer-height.ts'

/**
 * Owner 2026-12-17: a long prompt made the composer tall and nothing made it shorter. A drag of its top edge sets the
 * field's height, for a short draft and a long one alike, kept between one line and half of the chat view (owner
 * 2026-12-18). That the field follows it is proved in a browser, in `apps/web/test/composer-keep.system.test.ts`.
 */
describe('the composer height a drag sets', () => {
  it('keeps one line at least, so a drag down never hides the field', () => {
    assert.strictEqual(ComposerHeight.clamp({ height: 10, view: 900 }), 44)
  })

  it('leaves the conversation half of the chat view at most', () => {
    assert.strictEqual(ComposerHeight.clamp({ height: 2_000, view: 900 }), 450)
  })

  it('takes a height in between as dragged, in whole pixels', () => {
    assert.strictEqual(ComposerHeight.clamp({ height: 180.6, view: 900 }), 181)
  })
})
