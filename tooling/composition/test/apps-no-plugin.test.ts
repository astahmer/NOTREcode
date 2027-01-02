import { assert, describe, it } from '@effect/vitest'
import { CompositionGuards } from '../guards.ts'

describe('apps reach plugins only through the kernel (G1, G2)', () => {
  it('reads string literals but import sources, so a specifier counts once as an import and once as a string', () => {
    const text = [
      "import { runsList } from '@notrecode/runs/contracts'",
      "const loader = () => import('@notrecode/runs')",
      "export * from '@notrecode/runs/settings'",
      "kernel.invokeById('nextPrompt.read')",
      'const label = `drafts.get`',
    ].join('\n')
    assert.deepStrictEqual(CompositionGuards.stringLiterals({ path: 'apps/web/src/x.ts', text }), ['nextPrompt.read'])
  })
})
