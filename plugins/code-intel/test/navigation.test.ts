import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { vcsSnapshotRelease } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, Path } from 'effect'
import { LspProtocol } from '../src/lsp/protocol.ts'
import { evictionsFor } from '../src/lsp/servers.ts'
import { groupReferences, Navigation, placeOf, SnapshotOwners } from '../src/navigation.ts'

const range = (line: number, character: number, endCharacter = character + 3) => ({
  start: { line, character },
  end: { line, character: endCharacter },
})

describe('navigation answers from a language server', () => {
  it('reads a definition as one Location, a Location array or LocationLinks (the link lands on its selection range)', () => {
    const location = { uri: 'file:///r/a.ts', range: range(1, 2) }
    assert.deepStrictEqual(LspProtocol.locations(location), [location])
    assert.deepStrictEqual(LspProtocol.locations([location, { uri: 'file:///r/b.ts', range: range(3, 0) }]).length, 2)
    assert.deepStrictEqual(
      LspProtocol.locations([
        { targetUri: 'file:///r/c.ts', targetRange: range(0, 0, 40), targetSelectionRange: range(0, 9), originSelectionRange: range(5, 1) },
      ]),
      [{ uri: 'file:///r/c.ts', range: range(0, 9) }],
    )
    assert.deepStrictEqual(LspProtocol.locations(null), [])
    assert.deepStrictEqual(LspProtocol.locations({ not: 'a location' }), [])
  })

  it('reads every hover shape as Markdown: MarkupContent, a string, a language block and an array of them', () => {
    assert.deepStrictEqual(LspProtocol.hover({ contents: { kind: 'markdown', value: '**x**' }, range: range(0, 1) }), {
      markdown: '**x**',
      range: range(0, 1),
    })
    assert.deepStrictEqual(LspProtocol.hover({ contents: 'plain words' }), { markdown: 'plain words', range: null })
    assert.deepStrictEqual(LspProtocol.hover({ contents: { language: 'ts', value: 'const x: number' } }).markdown, '```ts\nconst x: number\n```')
    assert.deepStrictEqual(
      LspProtocol.hover({ contents: [{ language: 'ts', value: 'function f(): void' }, '', 'Says hello.'] }).markdown,
      '```ts\nfunction f(): void\n```\n\nSays hello.',
    )
    assert.deepStrictEqual(LspProtocol.hover({ contents: { kind: 'plaintext', value: '   ' } }), { markdown: null, range: null })
    assert.deepStrictEqual(LspProtocol.hover(null), { markdown: null, range: null })
  })

  it('reads a nested DocumentSymbol tree as it is, at its selection range', () => {
    const outline = LspProtocol.outline([
      {
        name: 'Greeter',
        detail: 'class',
        kind: 5,
        range: { start: { line: 0, character: 0 }, end: { line: 6, character: 1 } },
        selectionRange: range(0, 6, 13),
        children: [{ name: 'greet', kind: 6, range: range(2, 2, 30), selectionRange: range(2, 2, 7) }],
      },
    ])
    assert.strictEqual(outline.length, 1)
    assert.strictEqual(outline[0]?.name, 'Greeter')
    assert.strictEqual(outline[0]?.detail, 'class')
    assert.deepStrictEqual(outline[0]?.at, { line: 0, character: 6 })
    assert.deepStrictEqual(
      outline[0]?.children.map(child => [child.name, child.kind, child.at.line]),
      [['greet', 6, 2]],
    )
  })

  it('nests a flat SymbolInformation list by range containment', () => {
    const outline = LspProtocol.outline([
      { name: 'Greeter', kind: 5, location: { uri: 'file:///r/a.ts', range: { start: { line: 0, character: 0 }, end: { line: 6, character: 1 } } } },
      { name: 'greet', kind: 6, containerName: 'Greeter', location: { uri: 'file:///r/a.ts', range: range(2, 2, 30) } },
      { name: 'main', kind: 12, location: { uri: 'file:///r/a.ts', range: range(8, 0, 20) } },
    ])
    assert.deepStrictEqual(
      outline.map(symbol => [symbol.name, symbol.children.map(child => child.name)]),
      [
        ['Greeter', ['greet']],
        ['main', []],
      ],
    )
  })
})

describe('navigation paths', () => {
  it.effect('names a file of the snapshot by its relative path and anything else by its absolute path, marked external', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const folder = '/cache/snapshots/abc123'
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///cache/snapshots/abc123/src/a.ts' }), { path: 'src/a.ts', external: false })
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///cache/snapshots/abc123/src/with%20space.ts' }), {
        path: 'src/with space.ts',
        external: false,
      })
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///usr/lib/node/lib.d.ts' }), { path: '/usr/lib/node/lib.d.ts', external: true })
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///cache/snapshots/abc123/node_modules/effect/index.d.ts' }), {
        path: '/cache/snapshots/abc123/node_modules/effect/index.d.ts',
        external: true,
      })
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///cache/snapshots/abc1234/a.ts' }), { path: '/cache/snapshots/abc1234/a.ts', external: true })
      // A dependency folder at any depth is a dependency, not the repository's code.
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'file:///cache/snapshots/abc123/plugins/x/node_modules/y/index.d.ts' }), {
        path: '/cache/snapshots/abc123/plugins/x/node_modules/y/index.d.ts',
        external: true,
      })
      // A pnpm workspace link inside the linked node_modules lands in the live checkout: the repository path, read at the commit, and partial.
      const live = '/work/repo'
      const sibling = 'file:///work/repo/packages/x/src/index.ts'
      assert.deepStrictEqual(placeOf({ folder, live, path, uri: sibling }), { path: 'packages/x/src/index.ts', external: false })
      assert.isTrue(Navigation.readsLive({ folder, live, path, uri: sibling }))
      assert.deepStrictEqual(placeOf({ folder, live, path, uri: 'file:///work/repo/node_modules/effect/index.d.ts' }), {
        path: '/work/repo/node_modules/effect/index.d.ts',
        external: true,
      })
      assert.isFalse(Navigation.readsLive({ folder, live, path, uri: 'file:///work/repo/node_modules/effect/index.d.ts' }))
      assert.isFalse(Navigation.readsLive({ folder, live, path, uri: 'file:///cache/snapshots/abc123/src/a.ts' }))
      assert.deepStrictEqual(placeOf({ folder, path, uri: 'jdt://contents/rt.jar/String.class' }), {
        path: 'jdt://contents/rt.jar/String.class',
        external: true,
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('groups references per file, the asked file first, with each line as its preview, and cuts at the limit', () => {
    const lines = new Map([
      ['src/b.ts', ['', '  greet()   ']],
      ['src/a.ts', ['greet()', 'x', 'y greet']],
    ])
    const grouped = groupReferences({
      places: [
        { path: 'src/a.ts', external: false, range: range(0, 0) },
        { path: '/lib/x.d.ts', external: true, range: range(4, 1) },
        { path: 'src/b.ts', external: false, range: range(1, 2) },
        { path: 'src/b.ts', external: false, range: range(0, 0) },
        { path: 'src/b.ts', external: false, range: range(1, 2) },
      ],
      first: 'src/b.ts',
      limit: 4,
      lines: file => lines.get(file),
    })
    assert.strictEqual(grouped.total, 5)
    assert.isTrue(grouped.truncated)
    assert.deepStrictEqual(
      grouped.files.map(file => [file.path, file.external, file.references.map(reference => `${reference.line}:${reference.col} ${reference.preview}`)]),
      [
        ['src/b.ts', false, ['1:1 ', '2:3 greet()', '2:3 greet()']],
        ['/lib/x.d.ts', true, ['5:2 ']],
      ],
    )
  })
})

describe('snapshot pool eviction', () => {
  const server = (key: string, lastUsed: number, warm: boolean, memoryBytes: number | undefined) => ({ key, lastUsed, warm, memoryBytes })

  it('stops nothing while the pool is under both caps', () => {
    assert.deepStrictEqual(evictionsFor({ servers: [server('a', 1, true, 100)], maxServers: 2, maxMemoryBytes: 1_000 }), [])
  })

  it('at the count cap stops a cold server before a warm one, even a more recently used cold one', () => {
    assert.deepStrictEqual(evictionsFor({ servers: [server('head', 1, true, 10), server('base', 5, false, 10)], maxServers: 2, maxMemoryBytes: undefined }), [
      'base',
    ])
  })

  it('over the memory cap stops servers, cold and least recently used first, until the rest fit', () => {
    const servers = [server('h1', 1, true, 600), server('h2', 9, true, 600), server('b1', 3, false, 300), server('b2', 2, false, 300)]
    assert.deepStrictEqual(evictionsFor({ servers, maxServers: 10, maxMemoryBytes: 1_000 }), ['b2', 'b1', 'h1'])
  })

  it('never stops a server for memory nobody could read', () => {
    assert.deepStrictEqual(
      evictionsFor({ servers: [server('a', 1, false, undefined), server('b', 2, false, undefined)], maxServers: 5, maxMemoryBytes: 1 }),
      [],
    )
  })

  it.effect('a release a stopped server forked never drops the hold of a request starting a server in the same snapshot', () =>
    Effect.gen(function* () {
      const released: Array<string> = []
      const kernel = yield* makeKernel(
        [
          definePlugin({
            id: 'release-recorder',
            version: '0.0.0',
            operations: [vcsSnapshotRelease],
            setup: Effect.succeed([
              contribute(vcsSnapshotRelease).impl({
                name: 'recorder',
                run: input => Effect.sync(() => (released.push(input.commitId), { removed: true, path: null })),
              }),
            ]),
          }),
        ],
        {},
      )
      const owners = new SnapshotOwners()
      const run = (effect: Effect.Effect<void, never, Kernel>) => Effect.provideService(effect, Kernel, kernel)
      const owner = { thread: 't1', by: 'code-intel' }
      let serving = false
      const inUse = () => serving
      // The server in /snap stopped; its release is forked. Before it runs, a new request holds the same snapshot.
      const ticket = owners.hold('/snap', 'c1', owner)
      yield* run(owners.release('/snap', inUse))
      assert.deepStrictEqual(released, [])
      // The request started its server and settles: still in use, still held.
      serving = true
      yield* run(owners.settle('/snap', ticket, inUse))
      assert.deepStrictEqual(released, [])
      // That server stops in turn: now nothing runs or prepares there, and the owner goes.
      serving = false
      yield* run(owners.release('/snap', inUse))
      assert.deepStrictEqual(released, ['c1'])
      // A request that starts no server lets the snapshot go when it settles.
      yield* run(owners.settle('/snap', owners.hold('/snap', 'c1', owner), inUse))
      assert.deepStrictEqual(released, ['c1', 'c1'])
    }).pipe(Effect.scoped),
  )
})
