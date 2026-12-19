import { assert, describe, it } from '@effect/vitest'
import { DependencyPins } from '../check.ts'

const workspaceYaml = (catalog: ReadonlyArray<string>): string =>
  ['packages:', '  - packages/*', '', 'catalog:', ...catalog, '', 'allowBuilds:', '  esbuild: true', ''].join('\n')

describe('dependency pins', () => {
  it('accepts one release, a commit-pinned tarball, an exact alias and the local protocols', () => {
    for (const spec of [
      '1.2.3',
      '2.0.0-beta.87',
      '7.1.0-beta.tsrs4',
      'https://pkg.pr.new/Effect-TS/ui/@effect/ui@4d6d7ec',
      'npm:@scope/other@1.0.0',
      'catalog:',
      'workspace:*',
      'link:../x',
    ])
      assert.isTrue(DependencyPins.isPinned(spec), spec)
  })

  it('refuses ranges, tags and unpinned URLs', () => {
    for (const spec of [
      '^1.2.3',
      '~1.2.3',
      'latest',
      '*',
      '>=1.0.0',
      '1.x',
      '1.2',
      '1.2.3 || 2.0.0',
      'https://pkg.pr.new/Effect-TS/ui/@effect/ui@main',
      'npm:other@^1.0.0',
    ])
      assert.isFalse(DependencyPins.isPinned(spec), spec)
  })

  it('reads the catalog block and stops at the next top-level key', () => {
    assert.deepStrictEqual(
      DependencyPins.catalogEntries(workspaceYaml(["  '@effect/ui': https://pkg.pr.new/x@4d6d7ec", '  # a comment', "  'vite': 8.4.4", '  yaml: 2.9.1'])),
      [
        { name: '@effect/ui', spec: 'https://pkg.pr.new/x@4d6d7ec' },
        { name: 'vite', spec: '8.4.4' },
        { name: 'yaml', spec: '2.9.1' },
      ],
    )
  })

  it('names each range in the catalog and in installed manifest fields, never in peers', () => {
    const found = DependencyPins.unpinned({
      workspaceYaml: workspaceYaml(['  vite: ^8.4.4', '  yaml: 2.9.1', '  effect: workspace:*']),
      manifests: [
        { file: 'packages/a/package.json', dependencies: { yaml: 'catalog:', smol: 'latest' }, devDependencies: { knip: '~6.56.2' } },
        { file: 'packages/b/package.json', optionalDependencies: { sharp: '0.35.6' } },
      ],
    })
    assert.deepStrictEqual(found, [
      { file: 'pnpm-workspace.yaml', field: 'catalog', name: 'vite', spec: '^8.4.4' },
      { file: 'pnpm-workspace.yaml', field: 'catalog', name: 'effect', spec: 'workspace:*' },
      { file: 'packages/a/package.json', field: 'dependencies', name: 'smol', spec: 'latest' },
      { file: 'packages/a/package.json', field: 'devDependencies', name: 'knip', spec: '~6.56.2' },
    ])
  })
})
