import { assert, describe, it } from '@effect/vitest'
import { type AllowedCrossing, PluginImports, type PluginPackage } from '../imports.ts'

const plugin = (directory: string, name: string, specifiers: ReadonlyArray<string>): PluginPackage => ({
  directory,
  name,
  specifiers: new Set(specifiers),
})

const plugins = [
  plugin('plugins/accounts', '@notrecode/accounts', ['@notrecode/accounts', '@notrecode/accounts/contracts']),
  plugin('plugins/keep-awake', '@notrecode/keep-awake', ['@notrecode/keep-awake']),
]

const importing = (path: string, lines: ReadonlyArray<string>) => ({ path, imports: PluginImports.of({ path, text: lines.join('\n') }) })

describe('plugin boundaries', () => {
  it('reads a static import, a type import, a re-export and a dynamic import, and nothing else', () => {
    const text = [
      "import { a } from '@notrecode/keep-awake'",
      "import type { B } from '@notrecode/keep-awake/src/hidden.ts'",
      "export { c } from '@notrecode/keep-awake/contracts'",
      "const d = await import('@notrecode/keep-awake/src/dynamic.ts')",
      "// import { e } from '@notrecode/keep-awake/src/commented.ts'",
      "const f = '@notrecode/keep-awake/src/string.ts'",
    ].join('\n')
    assert.deepStrictEqual(
      PluginImports.of({ path: 'plugins/accounts/src/plugin.ts', text }).map(found => `${found.line}:${found.specifier}`),
      ['1:@notrecode/keep-awake', '2:@notrecode/keep-awake/src/hidden.ts', '3:@notrecode/keep-awake/contracts', '4:@notrecode/keep-awake/src/dynamic.ts'],
    )
  })

  it('keeps a published specifier, and reports an unpublished subpath and a relative path into another plugin', () => {
    const crossings = PluginImports.cross({
      plugins,
      files: [
        importing('plugins/accounts/src/plugin.ts', [
          "import { contract } from '@notrecode/keep-awake'",
          "import { internals } from '@notrecode/keep-awake/src/inhibitor.ts'",
          "import { neighbour } from '../../keep-awake/src/counter.ts'",
          "import { own } from './store.ts'",
          "import { shared } from '@notrecode/kernel'",
        ]),
      ],
    })
    assert.deepStrictEqual(crossings.map(PluginImports.describe), [
      'plugins/accounts/src/plugin.ts:2 imports @notrecode/keep-awake/src/inhibitor.ts (that subpath is not in the package exports)',
      "plugins/accounts/src/plugin.ts:3 imports ../../keep-awake/src/counter.ts (a relative path into another plugin's files)",
    ])
    const allow: ReadonlyArray<AllowedCrossing> = [
      { from: 'plugins/accounts/src/plugin.ts', specifier: '@notrecode/keep-awake/src/inhibitor.ts', reason: 'fixture' },
    ]
    assert.isTrue(PluginImports.allowed(crossings[0]!, allow), 'the exact pair is what an entry matches')
    assert.isFalse(PluginImports.allowed(crossings[1]!, allow), 'a specifier an entry does not name stays a crossing')
  })

  it('reports an import of another plugin outside its contract subpaths and the extension subpaths it declares', () => {
    const crossings = PluginImports.nonContract({
      plugins: [
        plugin('plugins/runs', '@notrecode/runs', ['@notrecode/runs', '@notrecode/runs/contracts', '@notrecode/runs/authoring', '@notrecode/runs/render']),
        ...plugins,
      ],
      extensions: new Map([['@notrecode/runs', new Set(['authoring'])]]),
      files: [
        importing('plugins/accounts/src/plugin.ts', [
          "import { runsList } from '@notrecode/runs/contracts'",
          "import { author } from '@notrecode/runs/authoring'",
          "import type { Run } from '@notrecode/runs'",
          "const render = () => import('@notrecode/runs/render')",
          "import { own } from '@notrecode/accounts/store'",
        ]),
      ],
    })
    assert.deepStrictEqual(crossings.map(PluginImports.describe), [
      'plugins/accounts/src/plugin.ts:3 imports @notrecode/runs (not a contract subpath nor one the plugin lists in notrecode.extends)',
      'plugins/accounts/src/plugin.ts:4 imports @notrecode/runs/render (not a contract subpath nor one the plugin lists in notrecode.extends)',
    ])
  })
})
