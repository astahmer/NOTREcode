import { assert, describe, it } from '@effect/vitest'
import { type PackageScope, plan } from '../affected.ts'
import { Outside } from '../outside.ts'

const packages: ReadonlyArray<PackageScope> = [
  { name: '@notrecode/kernel', directory: 'packages/kernel', dependencies: [] },
  { name: '@notrecode/a', directory: 'plugins/a', dependencies: [] },
  { name: '@notrecode/b', directory: 'plugins/b', dependencies: ['@notrecode/a'] },
  { name: '@notrecode/c', directory: 'plugins/c', dependencies: [] },
  { name: '@notrecode/d', directory: 'plugins/d', dependencies: [] },
  { name: '@notrecode/e', directory: 'plugins/e', dependencies: [] },
  { name: '@notrecode/f', directory: 'plugins/f', dependencies: [] },
]

const printed = [
  "vitest.config.ts:from './tooling/queue/admit.ts'",
  "tooling/queue/admit.ts:from './limits.ts'",
  "tooling/gate/main.ts:from '../queue/limits.ts'",
  "tooling/gate/main.ts:from './table.json'",
  "tooling/quick/quick.ts:import('../quick/late.ts'",
  "plugins/a/test/harness.ts:from '../../../tooling/shared/scratch.ts'",
  "tooling/gate/compiled.ts:from '../queue/built.js'",
  'tooling/loader/load.ts:import(n',
  "tooling/loader/load.ts:from './table.ts'",
  "tooling/loader/broken.ts:from './missing.ts'",
  "tooling/gate/names.ts:from '@notrecode/c/contracts'",
  "tooling/helper/deep.ts:from '../../plugins/b/src/b.ts'",
  "tooling/gate/deep.ts:from '../helper/deep.ts'",
  "tooling/helper/back.ts:from '@notrecode/d'",
  "plugins/c/test/harness.ts:from '../../../tooling/helper/back.ts'",
  "tooling/loader/load.ts:from '@notrecode/e'",
  "plugins/a/test/e.test.ts:from '../../e/src/e.ts'",
  "plugins/a/test/rig.ts:from '@notrecode/f'",
  "plugins/c/test/rig.test.ts:from '../../a/test/rig.ts'",
]

const files = new Set([
  ...printed.map(line => line.slice(0, line.indexOf(':'))),
  'tooling/queue/limits.ts',
  'tooling/queue/built.ts',
  'tooling/gate/table.json',
  'tooling/quick/late.ts',
  'tooling/shared/scratch.ts',
  'tooling/loader/table.ts',
  'plugins/b/src/b.ts',
  'plugins/e/src/e.ts',
])

const graph = Outside.graph({ printed: printed.join('\n'), files })

const scope = (changed: ReadonlyArray<string>, manifestScriptsOnly = false) =>
  plan({
    changed,
    packages,
    include: packages.map(pkg => ({ entry: `${pkg.directory}/src`, directory: `${pkg.directory}/src` })),
    coverageLimit: 0.9,
    outside: { graph, include: ['tooling/gate', 'plugins/*/src', 'plugins/*/test', 'poc/*/*.ts', 'vitest.config.ts'], scriptsOnly: manifestScriptsOnly },
  })

describe('a changed file outside every package', () => {
  it('checks the listed files that import it, through a folder the include list leaves out', () => {
    assert.deepStrictEqual(scope(['tooling/queue/limits.ts']).include, ['tooling/gate/main.ts', 'vitest.config.ts'])
    assert.deepStrictEqual(scope(['tooling/gate/table.json']).include, ['tooling/gate/main.ts'])
  })

  it('checks itself when the include list names it', () => {
    assert.deepStrictEqual(scope(['vitest.config.ts']).include, ['vitest.config.ts'])
    assert.deepStrictEqual(scope(['tooling/gate/added.ts']).include, ['tooling/gate/added.ts'])
  })

  it('reaches the packages that import it and the packages that depend on those', () => {
    const planned = scope(['tooling/shared/scratch.ts'])
    assert.deepStrictEqual([planned.mode, planned.packages], ['affected', ['@notrecode/a', '@notrecode/b']])
  })

  it('checks nothing for a file no program reads', () => {
    for (const file of ['knip.jsonc', 'tooling/knip/caps.json', 'tooling/quick/late.ts']) assert.strictEqual(scope([file]).mode, 'none', file)
    assert.strictEqual(scope(['package.json'], true).mode, 'none')
  })

  it('adds nothing to the packages another file reaches', () => {
    assert.deepStrictEqual(scope(['knip.jsonc', 'package.json', 'plugins/c/src/x.ts'], true).include, ['plugins/c/src', 'tooling/gate/names.ts'])
  })

  it('follows a compiled name to its source', () => {
    assert.deepStrictEqual(scope(['tooling/queue/built.ts']).include, ['tooling/gate/compiled.ts'])
  })

  it('keeps the whole repository when the file or a reader holds a computed import or one that names no file', () => {
    for (const file of ['tooling/loader/load.ts', 'tooling/loader/table.ts', 'tooling/loader/broken.ts']) {
      const planned = scope([file])
      assert.strictEqual(planned.mode, 'all', file)
      assert.include(planned.reason, 'names no file')
    }
  })

  it('keeps the whole repository for what the imports cannot bound', () => {
    for (const file of [
      'package.json',
      'pnpm-lock.yaml',
      'tsconfig.json',
      'tsconfig.base.json',
      'patches/x.patch',
      'tooling/gate/globals.d.ts',
      'tooling/gate/x.mjs',
    ])
      assert.strictEqual(scope([file]).mode, 'all', file)
  })
})

describe('a changed package', () => {
  it('checks the listed file that imports it by name', () => {
    assert.deepStrictEqual(scope(['plugins/c/src/x.ts']).include, ['plugins/c/src', 'tooling/gate/names.ts'])
  })

  it('checks the listed file that reaches it by path, through a file the include list leaves out', () => {
    assert.deepStrictEqual(scope(['plugins/b/src/x.ts']).include, ['plugins/b/src', 'tooling/gate/deep.ts'])
  })

  it('checks the package a file outside leads back into, and what imports that one', () => {
    const planned = scope(['plugins/d/src/x.ts'])
    assert.deepStrictEqual(planned.packages, ['@notrecode/c', '@notrecode/d'])
    assert.deepStrictEqual(planned.include, ['plugins/c/src', 'plugins/d/src', 'tooling/gate/names.ts'])
  })

  it('stays narrow when a reader outside holds a computed import: the reader is known and is not listed', () => {
    assert.deepStrictEqual(scope(['plugins/e/src/x.ts']).include, ['plugins/a/test/e.test.ts', 'plugins/e/src'])
  })
})

describe('an import no manifest declares', () => {
  it('checks the importing file, not the rest of its package', () => {
    assert.deepStrictEqual(scope(['plugins/e/src/e.ts']).include, ['plugins/a/test/e.test.ts', 'plugins/e/src'])
  })

  it('checks the files that read the importing file', () => {
    const planned = scope(['plugins/f/src/x.ts'])
    assert.deepStrictEqual(planned.packages, ['@notrecode/f'])
    assert.deepStrictEqual(planned.include, ['plugins/a/test/rig.ts', 'plugins/c/test/rig.test.ts', 'plugins/f/src'])
  })
})

describe('outside', () => {
  it('ends on a cycle', () => {
    const cycle = Outside.graph({ printed: "a.ts:from './b.ts'\nb.ts:from './a.ts'", files: new Set(['a.ts', 'b.ts']) })
    assert.deepStrictEqual(Outside.readers('a.ts', cycle), { files: ['a.ts', 'b.ts'], opaque: undefined })
  })

  it('matches an include entry by whole names', () => {
    const include = ['tooling/gate', 'poc/*/*.ts']
    assert.isTrue(Outside.listed('tooling/gate/test/x.ts', include))
    assert.isTrue(Outside.listed('poc/x/main.ts', include))
    assert.isFalse(Outside.listed('tooling/gate-cache/x.ts', include))
    assert.isFalse(Outside.listed('poc/x/main.tsx', include))
  })

  it('tells a scripts-only manifest change from any other', () => {
    const text = (manifest: Readonly<Record<string, string | Readonly<Record<string, string>>>>) => JSON.stringify(manifest)
    assert.isTrue(Outside.scriptsOnly(text({ type: 'module', scripts: { a: '1' } }), text({ type: 'module', scripts: { a: '1', b: '2' } })))
    assert.isFalse(Outside.scriptsOnly(text({ type: 'module' }), text({ type: 'commonjs' })))
    assert.isFalse(Outside.scriptsOnly(text({ devDependencies: { x: '1.0.0' } }), text({ devDependencies: { x: '1.0.1' } })))
    assert.isFalse(Outside.scriptsOnly('not json', 'not json'))
  })
})
