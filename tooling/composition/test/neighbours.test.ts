import { assert, describe, it } from '@effect/vitest'
import { Neighbours } from '../neighbours.ts'

const packages = ['runs', 'threads', 'inbox', 'kernel'].map(name => ({
  directory: name === 'kernel' ? 'packages/kernel' : `plugins/${name}`,
  name: `@notrecode/${name}`,
}))

describe('loops only a test closes (G18)', () => {
  it('names a test that reaches back, directly or through a third plugin, and no test that looks down', () => {
    const graph = Neighbours.graph({
      packages,
      modules: [
        { path: 'plugins/threads/src/plugin.ts', specifiers: ['@notrecode/runs/contracts', '@notrecode/kernel/plugin'] },
        { path: 'plugins/inbox/src/plugin.ts', specifiers: ['@notrecode/threads/contracts', './own.ts', 'effect'] },
        { path: 'plugins/runs/test/recover.test.ts', specifiers: ['@notrecode/threads', '@notrecode/inbox', '@notrecode/kernel/plugin'] },
        { path: 'plugins/inbox/test/inbox.test.ts', specifiers: ['@notrecode/runs', '@notrecode/inbox'] },
      ],
    })
    assert.deepStrictEqual(Neighbours.testLoops(graph), ['plugins/runs → plugins/threads', 'plugins/runs → plugins/inbox'])
  })

  it('counts a published test helper as the test side, so it never makes a source cycle', () => {
    const graph = Neighbours.graph({
      packages,
      modules: [
        { path: 'plugins/threads/src/plugin.ts', specifiers: ['@notrecode/runs/contracts'] },
        { path: 'plugins/runs/src/testing.ts', specifiers: ['@notrecode/threads'] },
      ],
    })
    assert.isUndefined(graph.source.get('plugins/runs'))
    assert.deepStrictEqual(Neighbours.testLoops(graph), ['plugins/runs → plugins/threads'])
  })
})

describe('plugins that need many others (G19)', () => {
  const others = Array.from({ length: Neighbours.maxPluginDependencies + 1 }, (_, index) => `other-${index}`)
  const crowdedBy = (count: number) =>
    Neighbours.crowded(
      Neighbours.graph({
        packages: [...packages, ...others.map(name => ({ directory: `plugins/${name}`, name: `@notrecode/${name}` }))],
        modules: [
          {
            path: 'plugins/inbox/src/plugin.ts',
            specifiers: ['@notrecode/kernel/plugin', ...others.slice(0, count).map(name => `@notrecode/${name}/contracts`)],
          },
          { path: 'plugins/inbox/src/again.ts', specifiers: ['@notrecode/other-0/settings'] },
          { path: 'plugins/inbox/test/inbox.test.ts', specifiers: ['@notrecode/threads'] },
        ],
      }),
    )

  it('passes at the limit and reports one past it, counting each plugin once and no library or test', () => {
    assert.deepStrictEqual([...crowdedBy(Neighbours.maxPluginDependencies)], [])
    assert.deepStrictEqual([...crowdedBy(Neighbours.maxPluginDependencies + 1)], [['plugins/inbox', Neighbours.maxPluginDependencies + 1]])
  })
})
