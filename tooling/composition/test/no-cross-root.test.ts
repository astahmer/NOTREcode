import { assert, describe, it } from '@effect/vitest'
import { ImportScan } from '../../tree-rules/rules/imports.ts'
import { CompositionGuards } from '../guards.ts'

describe('a package is imported by name, never by a relative path from another root (G12)', () => {
  it('reports a relative import that leaves its root, and keeps one that stays inside it', () => {
    const path = 'plugins/runs/ui/scenes.ts'
    const text = [
      "import { scene } from '../../../tooling/ui-scenes/scene.ts'",
      "import type { Page } from '../../../apps/web/test/served-app.ts'",
      "import { own } from '../src/plugin.ts'",
      "import { neighbour } from '../../members/src/plugin.ts'",
      "const later = () => import('../../../packages/kernel/src/index.ts')",
    ].join('\n')
    assert.deepStrictEqual(CompositionGuards.crossRootImports({ path, imports: ImportScan.of({ path, text }) }), [
      '../../../tooling/ui-scenes/scene.ts',
      '../../../apps/web/test/served-app.ts',
      '../../../packages/kernel/src/index.ts',
    ])
  })
})
