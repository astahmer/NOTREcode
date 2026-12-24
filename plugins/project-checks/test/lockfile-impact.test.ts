import { assert, describe, it } from '@effect/vitest'
import { LockfileImpact } from '../src/lockfile-impact.ts'

/** A lockfile v9 the way pnpm writes it: pnpm's own document, then settings, importers, packages and snapshots. */
const lockfile = (input: { readonly left?: string; readonly ms?: string; readonly vite?: string; readonly settings?: string; readonly kit?: string }) =>
  [
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '',
    '---',
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    `  autoInstallPeers: ${input.settings ?? 'true'}`,
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    '      vitest:',
    '        specifier: 5.1.2',
    '        version: 5.1.2',
    '',
    '  plugins/a:',
    '    dependencies:',
    '      left-pad:',
    `        specifier: ${input.left ?? '1.0.0'}`,
    `        version: ${input.left ?? '1.0.0'}`,
    '      kit:',
    `        specifier: ${input.kit ?? 'link:../kit'}`,
    `        version: ${input.kit ?? 'link:../kit'}`,
    '',
    '  plugins/b:',
    '    dependencies:',
    '      debug:',
    '        specifier: 4.0.0',
    '        version: 4.0.0',
    '',
    'packages:',
    '',
    `  left-pad@${input.left ?? '1.0.0'}:`,
    `    resolution: {integrity: sha512-${input.left ?? '1.0.0'}}`,
    '',
    '  debug@4.0.0:',
    '    resolution: {integrity: sha512-debug}',
    '',
    `  ms@${input.ms ?? '2.0.0'}:`,
    `    resolution: {integrity: sha512-${input.ms ?? '2.0.0'}}`,
    '',
    `  esbuild@${input.vite ?? '0.1.0'}:`,
    `    resolution: {integrity: sha512-${input.vite ?? '0.1.0'}}`,
    '',
    'snapshots:',
    '',
    `  left-pad@${input.left ?? '1.0.0'}: {}`,
    '',
    '  debug@4.0.0:',
    '    dependencies:',
    `      ms: ${input.ms ?? '2.0.0'}`,
    '',
    `  ms@${input.ms ?? '2.0.0'}: {}`,
    '',
    '  vitest@5.1.2:',
    '    dependencies:',
    `      esbuild: ${input.vite ?? '0.1.0'}`,
    '',
    `  esbuild@${input.vite ?? '0.1.0'}: {}`,
    '',
  ].join('\n')

describe('lockfile impact', () => {
  it('a version bump selects the importers that depend on that package, never all of them', () => {
    const impact = LockfileImpact.of({ before: lockfile({}), after: lockfile({ left: '1.1.0' }) })
    assert.deepStrictEqual(impact, { _tag: 'Importers', importers: ['plugins/a'], packages: ['left-pad'], gained: new Map() })
  })

  it('a transitive bump reaches the importers whose dependencies depend on it', () => {
    const impact = LockfileImpact.of({ before: lockfile({}), after: lockfile({ ms: '2.1.0' }) })
    assert.deepStrictEqual(impact, { _tag: 'Importers', importers: ['plugins/b'], packages: ['debug', 'ms'], gained: new Map() })
  })

  it('a new workspace link selects the importer whose entry changed', () => {
    const impact = LockfileImpact.of({ before: lockfile({}), after: lockfile({ kit: 'link:../kit2' }) })
    assert.deepStrictEqual(impact, { _tag: 'Importers', importers: ['plugins/a'], packages: [], gained: new Map() })
  })

  it('an importer that only gained a dependency is named with it, not with those that moved', () => {
    const added = '      new-pad:\n        specifier: 1.0.0\n        version: 1.0.0\n      kit:\n'
    const after = lockfile({}).replace('      kit:\n', added)
    assert.deepStrictEqual(LockfileImpact.of({ before: lockfile({}), after }), {
      _tag: 'Importers',
      importers: [],
      packages: [],
      gained: new Map([['plugins/a', ['new-pad']]]),
    })
    const both = LockfileImpact.of({ before: lockfile({}), after: lockfile({ left: '1.1.0' }).replace('      kit:\n', added) })
    assert.deepStrictEqual(both, { _tag: 'Importers', importers: ['plugins/a'], packages: ['left-pad'], gained: new Map() })
  })

  it('a package the test runner depends on, even transitively, is the toolchain', () => {
    const impact = LockfileImpact.of({ before: lockfile({}), after: lockfile({ vite: '0.2.0' }) })
    assert.strictEqual(impact._tag, 'Toolchain')
    assert.include(impact._tag === 'Toolchain' ? impact.why : '', 'vitest')
  })

  it('a changed patch reaches the importers of the patched package, and the toolchain only through its own packages', () => {
    const patch = (name: string, hash: string) =>
      lockfile({}).replace('importers:\n\n  .:\n    devDependencies:', `patchedDependencies:\n  ${name}: ${hash}\n\nimporters:\n\n  .:\n    devDependencies:`)
    assert.deepStrictEqual(LockfileImpact.of({ before: patch('ms@2.0.0', 'one'), after: patch('ms@2.0.0', 'two') }), {
      _tag: 'Importers',
      importers: ['plugins/b'],
      packages: ['ms'],
      gained: new Map(),
    })
    assert.strictEqual(LockfileImpact.of({ before: patch('esbuild', 'one'), after: patch('esbuild', 'two') })._tag, 'Toolchain')
  })

  it("the lockfile's settings and pnpm's own document are the toolchain", () => {
    assert.strictEqual(LockfileImpact.of({ before: lockfile({}), after: lockfile({ settings: 'false' }) })._tag, 'Toolchain')
    assert.strictEqual(
      LockfileImpact.of({ before: lockfile({}), after: lockfile({}).replace('configDependencies: {}', 'configDependencies: { x: 1 }') })._tag,
      'Toolchain',
    )
  })

  it('an unchanged lockfile reaches nothing', () => {
    assert.deepStrictEqual(LockfileImpact.of({ before: lockfile({}), after: lockfile({}) }), {
      _tag: 'Importers',
      importers: [],
      packages: [],
      gained: new Map(),
    })
  })

  it('names packages by scope and name, and owns paths by the deepest importer', () => {
    assert.strictEqual(LockfileImpact.packageName('@effect/ui@https://pkg.pr.new/Effect-TS/ui/@effect/ui@4d6d7ec'), '@effect/ui')
    assert.strictEqual(LockfileImpact.packageName('debug@4.0.0(supports-color@8.0.0)'), 'debug')
    assert.strictEqual(LockfileImpact.owner(['.', 'plugins/a', 'plugins/a/test'], 'plugins/a/test/x.test.ts'), 'plugins/a/test')
    assert.strictEqual(LockfileImpact.owner(['.', 'plugins/a'], 'tooling/x/y.ts'), '.')
  })
})
