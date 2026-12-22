import { assert, describe, it } from '@effect/vitest'
import { Format } from '../src/format.ts'

describe('a tool call human summary', () => {
  it('reads its summary field and never dumps nested objects or arrays as raw JSON', () => {
    assert.strictEqual(
      Format.humanSummary({ query: 'select:banner.hold', nested: { mode: 'fast', limit: 3 }, labels: ['alpha', 'beta'] }),
      'select:banner.hold',
    )
    assert.strictEqual(Format.humanSummary({ command: 'pnpm exec vitest run', cwd: '/tmp' }), 'pnpm exec vitest run')
    assert.strictEqual(Format.humanSummary({ path: 'src/a.ts', line: 3 }), 'src/a.ts')
    assert.strictEqual(Format.humanSummary({ nested: { mode: 'fast' }, labels: ['alpha', 'beta'] }), 'labels alpha, beta')
    assert.strictEqual(Format.humanSummary({ nested: { mode: 'fast' } }), '')
  })
})
