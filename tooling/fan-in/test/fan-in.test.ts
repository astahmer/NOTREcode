import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { FanInGraph, type SourceFile, type WorkspacePackage } from '../graph.ts'
import { FanInGuard } from '../guard.ts'

const { suiteKey, meanKey } = FanInGuard
const judgeFanIn = FanInGuard.judge
const buildGraph = FanInGraph.build
const countFanIn = FanInGraph.count

const hubPackage: WorkspacePackage = {
  directory: 'packages/hub',
  name: '@fixture/hub',
  exports: new Map([
    ['.', './src/index.ts'],
    ['./cli/*', './src/cli/*.ts'],
  ]),
}

const testFile = (index: number, text: string): SourceFile => ({ path: `packages/app/test/t${index}.test.ts`, text })

/**
 * Ten unit files that import the hub barrel, and one that imports the leaf directly. With ten files the threshold is
 * 4 (37 %) and the drift 1 (2 %).
 */
const base = (options: { readonly barrel?: string; readonly extraTests?: ReadonlyArray<SourceFile> } = {}): ReadonlyArray<SourceFile> => [
  { path: 'packages/hub/src/index.ts', text: options.barrel ?? "export { core } from './core.ts'" },
  { path: 'packages/hub/src/core.ts', text: 'export const core = 1' },
  { path: 'packages/hub/src/leaf.ts', text: 'export const leaf = 1\nexport type Leaf = number' },
  ...Array.from({ length: 9 }, (_, index) => testFile(index, "import { core } from '@fixture/hub'")),
  testFile(9, "import { leaf } from '../../hub/src/leaf.ts'"),
  ...(options.extraTests ?? []),
]

const graphOf = (files: ReadonlyArray<SourceFile>) => buildGraph({ files, packages: [hubPackage], setup: [] })

/** The frozen list a `--write` on the base tree would leave. */
const frozenBase = () => judgeFanIn({ graph: graphOf(base()), frozen: new Map() }).found

describe('the static import graph', () => {
  it('resolves relative paths, workspace exports, `*` subpaths and a `.js` spelling, and leaves installed packages out', () => {
    const modules = new Set(['packages/hub/src/index.ts', 'packages/hub/src/cli/run.ts', 'packages/app/src/a.ts'])
    const resolve = (from: string, specifier: string) => FanInGraph.resolve({ from, specifier, modules, packages: [hubPackage] })
    assert.strictEqual(resolve('packages/app/src/b.ts', './a.ts'), 'packages/app/src/a.ts')
    assert.strictEqual(resolve('packages/app/src/b.ts', './a.js'), 'packages/app/src/a.ts')
    assert.strictEqual(resolve('packages/app/src/b.ts', '@fixture/hub'), 'packages/hub/src/index.ts')
    assert.strictEqual(resolve('packages/app/src/b.ts', '@fixture/hub/cli/run'), 'packages/hub/src/cli/run.ts')
    assert.strictEqual(resolve('packages/app/src/b.ts', '@fixture/hub/missing'), undefined)
    assert.strictEqual(resolve('packages/app/src/b.ts', 'effect'), undefined)
  })

  it('counts value imports, re-exports and literal lazy imports, and erases `import type` and `export type`', () => {
    const files: ReadonlyArray<SourceFile> = [
      { path: 'packages/app/src/value.ts', text: '' },
      { path: 'packages/app/src/inline-type.ts', text: '' },
      { path: 'packages/app/src/erased.ts', text: '' },
      { path: 'packages/app/src/erased-export.ts', text: '' },
      { path: 'packages/app/src/lazy.ts', text: '' },
      {
        path: 'packages/app/test/a.test.ts',
        text: [
          "import { value } from '../src/value.ts'",
          // `verbatimModuleSyntax` keeps the import as `import '…'`, so the module still loads.
          "import { type Inline } from '../src/inline-type.ts'",
          "import type { Erased } from '../src/erased.ts'",
          "export type { Gone } from '../src/erased-export.ts'",
          "it('never runs', async () => { await import('../src/lazy.ts') })",
        ].join('\n'),
      },
    ]
    const counts = countFanIn(buildGraph({ files, packages: [], setup: [] }))
    assert.deepStrictEqual([...counts.byModule.keys()].toSorted(), ['packages/app/src/inline-type.ts', 'packages/app/src/lazy.ts', 'packages/app/src/value.ts'])
  })

  it('counts each unit file once through a diamond, a cycle and two spellings of one module, and never a file as its own loader', () => {
    const files: ReadonlyArray<SourceFile> = [
      { path: 'packages/hub/src/index.ts', text: "export * from './left.ts'\nexport * from './right.ts'" },
      { path: 'packages/hub/src/left.ts', text: "export * from './core.ts'\nexport * from './right.ts'" },
      { path: 'packages/hub/src/right.ts', text: "export * from './core.ts'\nexport * from './left.ts'" },
      { path: 'packages/hub/src/core.ts', text: "import './index.ts'" },
      { path: 'packages/app/test/a.test.ts', text: "import '@fixture/hub'\nimport '../../hub/src/core.ts'" },
      { path: 'packages/app/test/b.test.ts', text: "import '../../hub/src/core.ts'\nimport './a.test.ts'" },
    ]
    const counts = countFanIn(buildGraph({ files, packages: [hubPackage], setup: [] }))
    assert.strictEqual(counts.byModule.get('packages/hub/src/core.ts'), 2)
    assert.strictEqual(counts.byModule.get('packages/hub/src/index.ts'), 2)
    assert.strictEqual(counts.byModule.get('packages/app/test/a.test.ts'), 1)
  })

  it('answers the same counts whatever order the files are read in', () => {
    const forward = countFanIn(graphOf(base({ barrel: "export * from './core.ts'\nexport * from './leaf.ts'" })))
    const reversed = countFanIn(graphOf(base({ barrel: "export * from './core.ts'\nexport * from './leaf.ts'" }).toReversed()))
    assert.deepStrictEqual(new Map([...reversed.byModule].toSorted()), new Map([...forward.byModule].toSorted()))
  })
})

describe('the closure of one entry', () => {
  it.effect('follows relative, package and lazy imports to the end of the chain, and leaves types and unrelated files out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const files = {
        'packages/hub/package.json': JSON.stringify({ name: '@fixture/hub', exports: { '.': './src/index.ts' } }),
        'packages/hub/src/index.ts': "export { core } from './core.ts'",
        'packages/hub/src/core.ts': "export const core = () => import('./lazy.ts')",
        'packages/hub/src/lazy.ts': 'export const lazy = 1',
        'packages/hub/src/unrelated.ts': 'export const unrelated = 1',
        'plugins/app/src/main.ts': "import { near } from './near.ts'\nimport type { Shape } from './shape.ts'\nexport const main: Shape = near",
        'plugins/app/src/near.ts': "import { core } from '@fixture/hub'\nexport const near = core",
        'plugins/app/src/shape.ts': 'export type Shape = unknown',
      }
      yield* Effect.forEach(Object.entries(files), ([file, text]) =>
        Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), text)),
      )
      const closure = yield* FanInGraph.closure({ root, entry: 'plugins/app/src/main.ts' })
      assert.deepStrictEqual(closure.toSorted(), [
        'packages/hub/src/core.ts',
        'packages/hub/src/index.ts',
        'packages/hub/src/lazy.ts',
        'plugins/app/src/main.ts',
        'plugins/app/src/near.ts',
      ])
      assert.deepStrictEqual(yield* FanInGraph.closure({ root, entry: 'plugins/app/src/gone.ts' }), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('G15: no module becomes a hub of the unit test files', () => {
  it('an unchanged tree is green against the list its own --write froze', () => {
    const frozen = frozenBase()
    assert.deepStrictEqual(frozen.get('packages/hub/src/core.ts'), 9)
    assert.deepStrictEqual(frozen.get(suiteKey), 10)
    const verdict = judgeFanIn({ graph: graphOf(base()), frozen })
    assert.deepStrictEqual([verdict.grown, verdict.stale], [[], []])
  })

  it('fails a re-export that puts a leaf behind the barrel, naming the chain through the barrel; its type-only twin passes', () => {
    const frozen = frozenBase()
    const grown = judgeFanIn({ graph: graphOf(base({ barrel: "export { core } from './core.ts'\nexport { leaf } from './leaf.ts'" })), frozen }).grown
    assert.deepStrictEqual(grown.slice(0, 1), [
      'packages/hub/src/leaf.ts: 10 of 10 unit files (100.0 %), limit 4 — via packages/app/test/t0.test.ts → packages/hub/src/index.ts → packages/hub/src/leaf.ts',
    ])
    const typeOnly = judgeFanIn({ graph: graphOf(base({ barrel: "export { core } from './core.ts'\nexport type { Leaf } from './leaf.ts'" })), frozen })
    assert.deepStrictEqual(typeOnly.grown, [])
  })

  it('counts a new unit file the moment it exists, with no recorded run', () => {
    const frozen = new Map([...frozenBase(), ['packages/hub/src/core.ts', 5]])
    const extraTests = [testFile(10, "import '../../hub/src/core.ts'"), testFile(11, "import '../../hub/src/core.ts'")]
    const verdict = judgeFanIn({ graph: graphOf(base({ extraTests })), frozen })
    assert.match(verdict.grown.join('\n'), /^packages\/hub\/src\/core\.ts: 11 of 12 unit files/u)
  })

  it('lets the suite grow at the same mix: a frozen count is a share, not an absolute', () => {
    const doubled = [
      ...base(),
      ...Array.from({ length: 9 }, (_, index) => testFile(20 + index, "import { core } from '@fixture/hub'")),
      testFile(29, "import { leaf } from '../../hub/src/leaf.ts'"),
    ]
    const verdict = judgeFanIn({ graph: graphOf(doubled), frozen: frozenBase() })
    assert.deepStrictEqual([verdict.grown, verdict.stale], [[], []])
    assert.strictEqual(verdict.found.get(suiteKey), 20)
  })

  it('shrinks only: a drop past the drift is stale, --write lowers the cap and never raises it, and growth past it fails', () => {
    const files = (loaders: number) => [
      { path: 'packages/hub/src/core.ts', text: 'export const core = 1' },
      ...Array.from({ length: 10 }, (_, index) => testFile(index, index < loaders ? "import '../../hub/src/core.ts'" : '')),
    ]
    const frozen = new Map([
      [suiteKey, 10],
      ['packages/hub/src/core.ts', 9],
    ])
    const dropped = judgeFanIn({ graph: graphOf(files(7)), frozen })
    assert.deepStrictEqual(dropped.stale, ['packages/hub/src/core.ts: 7 of 10 unit files, frozen 9 of 10'])
    assert.strictEqual(dropped.found.get('packages/hub/src/core.ts'), 7)
    const lowered = new Map([...frozen, ['packages/hub/src/core.ts', 7]])
    const within = judgeFanIn({ graph: graphOf(files(8)), frozen: lowered })
    assert.deepStrictEqual([within.grown, within.stale], [[], []])
    assert.strictEqual(within.found.get('packages/hub/src/core.ts'), 7, 'a count inside the drift writes the frozen value back')
    assert.strictEqual(judgeFanIn({ graph: graphOf(files(9)), frozen: lowered }).grown.length, 1)
  })

  it('drops a frozen module only once its share leaves the band under the line', () => {
    const frozen = new Map([
      [suiteKey, 10],
      ['packages/hub/src/core.ts', 5],
    ])
    const files = (loaders: number) => [
      { path: 'packages/hub/src/core.ts', text: '' },
      ...Array.from({ length: 10 }, (_, index) => testFile(index, index < loaders ? "import '../../hub/src/core.ts'" : '')),
    ]
    // 40 % of the suite: under the 37 % line, still inside the 35 % drop, so the row stays.
    const kept = judgeFanIn({ graph: graphOf(files(4)), frozen })
    assert.deepStrictEqual(kept.stale, [])
    assert.strictEqual(kept.found.get('packages/hub/src/core.ts'), 4)
    // 30 %: out of the band, so the row leaves.
    const dropped = judgeFanIn({ graph: graphOf(files(3)), frozen })
    assert.deepStrictEqual(dropped.stale, ['packages/hub/src/core.ts: 3 of 10 unit files, frozen 5 of 10'])
    assert.isFalse(dropped.found.has('packages/hub/src/core.ts'))
  })

  it('holds a module resting on the line: 38 % does not board, 36 % does not drop', () => {
    const files = (loaders: number) => [
      { path: 'packages/hub/src/core.ts', text: 'export const core = 1' },
      ...Array.from({ length: 100 }, (_, index) => testFile(index, index < loaders ? "import '../../hub/src/core.ts'" : '')),
    ]
    // 38 of 100 = 38 %: over the 37 % line, inside the 39 % board, so nothing flips in either direction.
    const fresh = judgeFanIn({ graph: graphOf(files(38)), frozen: new Map() })
    assert.deepStrictEqual(fresh.grown, [])
    assert.isFalse(fresh.found.has('packages/hub/src/core.ts'))
    const frozen = new Map([
      [suiteKey, 100],
      ['packages/hub/src/core.ts', 37],
    ])
    const kept = judgeFanIn({ graph: graphOf(files(36)), frozen })
    assert.deepStrictEqual(kept.stale, [])
    assert.strictEqual(kept.found.get('packages/hub/src/core.ts'), 36)
    // The band has edges: 40 % boards, 34 % drops.
    assert.match(
      judgeFanIn({ graph: graphOf(files(40)), frozen: new Map() }).grown.join('\n'),
      /^packages\/hub\/src\/core\.ts: 40 of 100 unit files \(40\.0 %\), limit 39/u,
    )
    assert.match(judgeFanIn({ graph: graphOf(files(34)), frozen }).stale.join('\n'), /^packages\/hub\/src\/core\.ts: 34 of 100 unit files, frozen 37 of 100/u)
  })

  it('carries a cap across a proven move: the old path is gone, the new one in the same package loads as many files', () => {
    const frozen = frozenBase()
    const renamed = base()
      .map(file => (file.path === 'packages/hub/src/core.ts' ? { ...file, path: 'packages/hub/src/kernel.ts' } : file))
      .map(file => (file.path === 'packages/hub/src/index.ts' ? { ...file, text: "export { core } from './kernel.ts'" } : file))
    const verdict = judgeFanIn({ graph: graphOf(renamed), frozen })
    assert.deepStrictEqual(verdict.grown, [])
    assert.deepStrictEqual(verdict.stale, ['packages/hub/src/core.ts: moved to packages/hub/src/kernel.ts, 9 of 10 unit files: --write carries its cap'])
    assert.strictEqual(verdict.found.get('packages/hub/src/kernel.ts'), 9)
    assert.isFalse(verdict.found.has('packages/hub/src/core.ts'))
  })

  it('stores a lowered count at the frozen suite scale so a kept suite size does not loosen the cap', () => {
    const files = [
      { path: 'packages/hub/src/core.ts', text: 'export const core = 1' },
      ...Array.from({ length: 120 }, (_, index) => testFile(index, index < 60 ? "import '../../hub/src/core.ts'" : '')),
    ]
    const frozen = new Map([
      [suiteKey, 100],
      ['packages/hub/src/core.ts', 80],
    ])
    const verdict = judgeFanIn({ graph: graphOf(files), frozen })
    assert.include(verdict.stale.join('\n'), 'packages/hub/src/core.ts: 60 of 120 unit files, frozen 80 of 100')
    assert.strictEqual(verdict.found.get('packages/hub/src/core.ts'), 50, 'stored at 100 unit files, not at 120')
  })

  it('treats a copy and a move that also grows as new hubs, not moves', () => {
    const frozen = frozenBase()
    const copied = [...base(), { path: 'packages/hub/src/kernel.ts', text: 'export const core = 1' }].map(file =>
      file.path === 'packages/hub/src/index.ts' ? { ...file, text: "export { core } from './core.ts'\nexport { core as k } from './kernel.ts'" } : file,
    )
    assert.match(judgeFanIn({ graph: graphOf(copied), frozen }).grown.join('\n'), /^packages\/hub\/src\/kernel\.ts: 9 of 10/u)
    const movedAndGrown = base()
      .map(file => (file.path === 'packages/hub/src/core.ts' ? { ...file, path: 'packages/hub/src/kernel.ts' } : file))
      .map(file => (file.path === 'packages/hub/src/index.ts' ? { ...file, text: "export { core } from './kernel.ts'" } : file))
    const tight = new Map([...frozen, ['packages/hub/src/core.ts', 5]])
    assert.match(judgeFanIn({ graph: graphOf(movedAndGrown), frozen: tight }).grown.join('\n'), /^packages\/hub\/src\/kernel\.ts: 9 of 10/u)
  })

  it('never lets --write freeze a new hub or raise a cap: what it would write keeps the guard red', () => {
    const frozen = frozenBase()
    const hub = base({ barrel: "export { core } from './core.ts'\nexport { leaf } from './leaf.ts'" })
    const first = judgeFanIn({ graph: graphOf(hub), frozen })
    assert.isFalse(first.found.has('packages/hub/src/leaf.ts'))
    assert.isNotEmpty(judgeFanIn({ graph: graphOf(hub), frozen: first.found }).grown)
    const tight = new Map([...frozen, ['packages/hub/src/core.ts', 5]])
    assert.strictEqual(judgeFanIn({ graph: graphOf(base()), frozen: tight }).found.get('packages/hub/src/core.ts'), 5)
  })

  it('fails the total budget when the suite as a whole loads more per file, even with no module over the threshold', () => {
    const wide = Array.from({ length: 30 }, (_, index) => ({ path: `packages/hub/src/m${index}.ts`, text: '' }))
    const files = (wideLoaders: number) => [
      ...wide,
      ...Array.from({ length: 10 }, (_, index) =>
        testFile(index, index < wideLoaders ? wide.map(file => `import '../../hub/src/${file.path.split('/').at(-1)}'`).join('\n') : ''),
      ),
    ]
    const frozen = judgeFanIn({ graph: graphOf(files(1)), frozen: new Map() }).found
    assert.strictEqual(frozen.get(meanKey), 3)
    const verdict = judgeFanIn({ graph: graphOf(files(2)), frozen })
    assert.deepStrictEqual(verdict.grown.filter(line => line.startsWith(meanKey)).length, 1)
    assert.strictEqual(verdict.found.get(meanKey), 3, '--write keeps the frozen budget')
  })
})
