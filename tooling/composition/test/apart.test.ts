import { assert, describe, it } from '@effect/vitest'
import { ImportScan } from '../../tree-rules/rules/imports.ts'
import { PathClimbs } from '../../tree-rules/rules/path-climbs.ts'
import { type Declared, PluginApart } from '../apart.ts'

const manifest = (name: string, runtime: ReadonlyArray<string>, dev: ReadonlyArray<string> = []): Declared => ({
  name,
  runtime: new Set(runtime),
  all: new Set([...runtime, ...dev]),
})

const undeclared = (path: string, lines: ReadonlyArray<string>) =>
  PluginApart.undeclared({
    path,
    imports: ImportScan.of({ path, text: lines.join('\n') }),
    plugin: manifest('@notrecode/goals', ['effect', '@notrecode/kernel'], ['@effect/platform-node']),
    test: manifest('@notrecode/goals-test', ['vitest']),
  })

const outside = (path: string, lines: ReadonlyArray<string>) =>
  PluginApart.outside({
    path,
    climbs: PathClimbs.of({ path, text: lines.join('\n') }),
    directories: new Set(['plugins/goals', 'plugins/runs']),
  })

describe('a plugin works from another repository', () => {
  it('reports a package no manifest of the plugin declares, and a dev dependency that src loads (G22)', () => {
    const lines = [
      "import { Effect } from 'effect'",
      "import { it } from 'vitest'",
      "import { it as effectIt } from '@effect/vitest'",
      "import { goals } from '@notrecode/goals/contracts'",
      "import { own } from '../src/plugin.ts'",
      `import '${['node', 'fs'].join(':')}'`,
      "import * as NodeServices from '@effect/platform-node/NodeServices'",
    ]
    assert.deepStrictEqual(undeclared('plugins/goals/test/goals.test.ts', lines), ['@effect/vitest'])
    assert.deepStrictEqual(undeclared('plugins/goals/src/main.ts', ["import * as NodeServices from '@effect/platform-node/NodeServices'"]), [
      '@effect/platform-node',
    ])
    assert.deepStrictEqual(undeclared('plugins/goals/src/main.ts', ["import type { NodeServices } from '@effect/platform-node/NodeServices'"]), [])
  })

  it('reports a path that leaves the plugin however it is written, and no path inside it (G20)', () => {
    assert.deepStrictEqual(
      outside('plugins/goals/test/goals.test.ts', [
        "import { harness } from '../../runs/test/harness.ts'",
        "const root = new URL('../../../', import.meta.url)",
        "const plugins = path.join(import.meta.dirname, '..', '..', '..', 'packages', name)",
        "const own = path.join(import.meta.dirname, '..', 'src')",
        "import { own } from '../src/plugin.ts'",
      ]),
      ['plugins/runs', '.', 'packages'],
    )
  })

  it('leaves a path a fixture only writes as text', () => {
    assert.deepStrictEqual(outside('plugins/goals/test/goals.test.ts', ["const escape = '../../etc/passwd'", "const far = '../../../../../../etc'"]), [])
  })
})
