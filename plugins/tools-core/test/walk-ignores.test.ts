import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fsGlob, fsList } from '../src/contracts.ts'
import { workspace } from './harness.ts'

/** A scratch home holding a global gitignore, so the walk never reads the real one. */
const homeWith = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-home-' })
    yield* Effect.forEach(
      Object.entries(files),
      ([file, content]) =>
        Effect.andThen(fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true }), fs.writeFileString(path.join(home, file), content)),
      { discard: true },
    )

    return home
  })

const globbed = (options: { readonly home: string; readonly files: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const { kernel } = yield* workspace({ tools: { home: options.home }, files: options.files })

    return (yield* kernel.invoke(fsGlob, { pattern: '*.txt' })).paths
  })

// Owner note on ask rsp719ch (2026-12-21): a workspace with no .gitignore walked dist/.tmp whole, and the walk read
// neither .ignore, .git/info/exclude nor the global gitignore.
describe('the search walk honours the gitignore family', () => {
  it.live('a workspace with no ignore file skips build output and scratch folders', () =>
    Effect.gen(function* () {
      const home = yield* homeWith({})
      const paths = yield* globbed({
        home,
        files: { 'src/a.txt': 'a', 'dist/b.txt': 'b', '.tmp/c.txt': 'c', 'node_modules/x/d.txt': 'd', 'coverage/e.txt': 'e' },
      })
      assert.deepStrictEqual(paths, ['src/a.txt'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a workspace whose .gitignore leaves dist out still searches dist', () =>
    Effect.gen(function* () {
      const home = yield* homeWith({})
      const paths = yield* globbed({ home, files: { '.gitignore': 'secret/\n', 'src/a.txt': 'a', 'dist/b.txt': 'b', 'secret/c.txt': 'c' } })
      assert.deepStrictEqual(paths, ['dist/b.txt', 'src/a.txt'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('.ignore, .git/info/exclude, the XDG global ignore and core.excludesFile all hide files', () =>
    Effect.gen(function* () {
      const files = {
        '.gitignore': '# nothing\n',
        '.ignore': 'by-ignore/\n',
        'src/.ignore': 'nested.txt\n',
        '.git/info/exclude': 'by-exclude.txt\n',
        'src/a.txt': 'a',
        'src/nested.txt': 'n',
        'by-ignore/b.txt': 'b',
        'by-exclude.txt': 'e',
        'debug-global.txt': 'g',
      }
      const xdg = yield* homeWith({ '.config/git/ignore': 'debug-*.txt\n' })
      assert.deepStrictEqual(yield* globbed({ home: xdg, files }), ['src/a.txt'])

      const configured = yield* homeWith({ '.gitconfig': '[user]\n  name = x\n[core]\n  excludesFile = ~/my-ignores\n', 'my-ignores': 'debug-*.txt\n' })
      assert.deepStrictEqual(yield* globbed({ home: configured, files }), ['src/a.txt'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('fs.list marks what .ignore and the defaults hide as ignored', () =>
    Effect.gen(function* () {
      const home = yield* homeWith({})
      const { kernel } = yield* workspace({ tools: { home }, files: { 'src/a.txt': 'a', 'dist/b.txt': 'b', 'pkg/.ignore': 'gen/\n', 'pkg/gen/c.txt': 'c' } })
      const root = yield* kernel.invoke(fsList, {})
      assert.deepStrictEqual(
        root.entries.filter(entry => entry.ignored).map(entry => entry.name),
        ['dist'],
      )
      const pkg = yield* kernel.invoke(fsList, { path: 'pkg' })
      assert.deepStrictEqual(
        pkg.entries.filter(entry => entry.ignored).map(entry => entry.name),
        ['gen'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
