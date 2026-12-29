import { assert, describe, it } from '@effect/vitest'
import { stallDetails } from '../src/web/stall-notice.ts'

describe('local freeze notice', () => {
  it('reads the original worker format and leaves out unknown fields', () => {
    const sample = { build: 'abc', command: 'enter', view: 'thread', actions: 2, panels: 1, frame: { ms: 5010, script: 'boot.js', fn: 'render' } }
    const saved = stallDetails({
      at: 123,
      samples: [
        { ...sample, input: 'private' },
        { ...sample, frame: null },
      ],
    })
    assert.include(saved?.text, '5010 ms · boot.js · render')
    assert.notInclude(saved?.text, 'private')
    assert.isNull(stallDetails({ at: 123, samples: [{ ...sample, command: 'private text' }] }))
    assert.isNull(stallDetails(undefined))
  })
})
