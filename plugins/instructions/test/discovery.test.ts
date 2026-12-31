import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'
import { describeReason } from '../src/explain.ts'
import { instructions, platform, tree, write } from './fixtures.ts'

const names = (root: string, paths: ReadonlyArray<string>) => paths.map(file => file.slice(root.length + 1))

describe.concurrent('nesting order', () => {
  it.effect('loads global roots, then workspace root down to cwd, then nested directories of touched paths, outermost first', () =>
    Effect.gen(function* () {
      const root = yield* tree({
        'home/.config/notrecode/AGENTS.md': 'global notrecode',
        'home/.dsh/AGENTS.md': 'global dsh',
        'repo/.jj/repo': '',
        'repo/AGENTS.md': 'root',
        'repo/a/AGENTS.md': 'a',
        'repo/a/b/CLAUDE.md': 'a/b claude',
        'repo/a/b/AGENTS.md': 'a/b agents',
        'repo/a/b/deep/er/AGENTS.md': 'deep',
        'repo/a/b/deep/er/x.ts': '',
        'repo/c/AGENTS.md': 'sibling',
        'repo/c/y.ts': '',
        'repo/unrelated/AGENTS.md': 'never',
      })
      const service = yield* instructions({ home: `${root}/home`, globalRoots: ['~/.config/notrecode', '~/.dsh'] })
      const resolved = yield* service.resolve({ cwd: `${root}/repo/a/b`, paths: ['deep/er/x.ts', `${root}/repo/c/y.ts`] })

      assert.strictEqual(resolved.workspaceRoot, `${root}/repo`)
      assert.deepStrictEqual(
        resolved.documents.map(document => [document.path.slice(root.length + 1), document.scope, document.content]),
        [
          ['home/.config/notrecode/AGENTS.md', 'global', 'global notrecode'],
          ['home/.dsh/AGENTS.md', 'global', 'global dsh'],
          ['repo/AGENTS.md', 'project', 'root'],
          ['repo/a/AGENTS.md', 'project', 'a'],
          ['repo/a/b/AGENTS.md', 'project', 'a/b agents'],
          ['repo/a/b/CLAUDE.md', 'project', 'a/b claude'],
          ['repo/c/AGENTS.md', 'directory', 'sibling'],
          ['repo/a/b/deep/er/AGENTS.md', 'directory', 'deep'],
        ],
      )
      const deep = resolved.documents.at(-1)
      assert.deepStrictEqual(deep?.reason, { _tag: 'Nested', directory: `${root}/repo/a/b/deep/er`, touched: `${root}/repo/a/b/deep/er/x.ts` })
      assert.strictEqual(
        deep === undefined ? '' : describeReason(deep),
        `folder instructions in ${root}/repo/a/b/deep/er, for touched path ${root}/repo/a/b/deep/er/x.ts`,
      )
      assert.deepStrictEqual(resolved.documents[3]?.reason, { _tag: 'Ancestor', directory: `${root}/repo/a`, cwd: `${root}/repo/a/b` })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('without a workspace marker the walk stays in cwd; an explicit workspaceRoot extends it', () =>
    Effect.gen(function* () {
      const root = yield* tree({ 'AGENTS.md': 'outer', 'inner/AGENTS.md': 'inner' })
      const service = yield* instructions()
      const alone = yield* service.resolve({ cwd: `${root}/inner` })
      assert.deepStrictEqual(
        alone.documents.map(document => document.content),
        ['inner'],
      )
      const rooted = yield* service.resolve({ cwd: `${root}/inner`, workspaceRoot: root })
      assert.deepStrictEqual(
        rooted.documents.map(document => document.content),
        ['outer', 'inner'],
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a CLAUDE.md symlinked to AGENTS.md loads once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({ 'AGENTS.md': 'shared' })
      yield* fs.symlink(`${root}/AGENTS.md`, `${root}/CLAUDE.md`)
      const service = yield* instructions()
      const resolved = yield* service.resolve({ cwd: root })
      assert.deepStrictEqual(
        names(
          root,
          resolved.documents.map(document => document.path),
        ),
        ['AGENTS.md'],
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('rejects a relative cwd and a cwd outside the workspace root, with a recovery path', () =>
    Effect.gen(function* () {
      const root = yield* tree({ 'a/AGENTS.md': 'a', 'b/AGENTS.md': 'b' })
      const service = yield* instructions()
      const relative = yield* Effect.flip(service.resolve({ cwd: 'a' }))
      assert.strictEqual(relative._tag, 'InstructionsError')
      assert.include(relative._tag === 'InstructionsError' ? relative.hint : '', 'absolute')
      const outside = yield* Effect.flip(service.resolve({ cwd: `${root}/a`, workspaceRoot: `${root}/b` }))
      assert.strictEqual(outside._tag, 'InstructionsError')
    }).pipe(Effect.provide(platform)),
  )
})

describe.concurrent('imports', () => {
  it.effect('expands @path imports after their importer, once each, cutting cycles and skipping code', () =>
    Effect.gen(function* () {
      const root = yield* tree({
        '.git/HEAD': '',
        'AGENTS.md': [
          'Read @docs/one.md.',
          'Literal `@docs/literal.md` and mail me@host.dev.',
          '```',
          '@docs/fenced.md',
          '```',
          'Missing @docs/missing.md',
        ].join('\n'),
        'docs/one.md': 'one imports @two.md',
        'docs/two.md': 'two imports @one.md and @../AGENTS.md',
        'docs/literal.md': 'literal',
        'docs/fenced.md': 'fenced',
      })
      const service = yield* instructions()
      const resolved = yield* service.resolve({ cwd: root })
      assert.deepStrictEqual(
        names(
          root,
          resolved.documents.map(document => document.path),
        ),
        ['AGENTS.md', 'docs/one.md', 'docs/two.md'],
      )
      assert.deepStrictEqual(resolved.documents[2]?.reason, { _tag: 'Imported', by: `${root}/docs/one.md`, depth: 2 })
      assert.strictEqual(resolved.documents[2]?.scope, 'project')

      const listed = yield* service.list({ cwd: root })
      assert.deepStrictEqual(listed.diagnostics, [
        `import cycle: ${root}/docs/two.md imports ${root}/docs/one.md again; ignored`,
        `import cycle: ${root}/docs/two.md imports ${root}/AGENTS.md again; ignored`,
      ])
      const missing = listed.entries.find(entry => entry.path === `${root}/docs/missing.md`)
      assert.deepStrictEqual(missing?.status, {
        _tag: 'Skipped',
        problem: 'imported file not found',
        recovery: 'fix the @path, create the file, or wrap the text in backticks to keep it literal',
      })
    }).pipe(Effect.provide(platform)),
  )

  it.effect('stops at the import depth limit and says how to raise it', () =>
    Effect.gen(function* () {
      const root = yield* tree({ '.git/HEAD': '', 'AGENTS.md': '@d1.md', 'd1.md': '@d2.md', 'd2.md': '@d3.md', 'd3.md': 'end' })
      const service = yield* instructions({ maxImportDepth: 2 })
      const listed = yield* service.list({ cwd: root })
      assert.deepStrictEqual(
        listed.entries.map(entry => [entry.path.slice(root.length + 1), entry.status._tag]),
        [
          ['AGENTS.md', 'Loaded'],
          ['d1.md', 'Loaded'],
          ['d2.md', 'Loaded'],
          ['d3.md', 'Skipped'],
        ],
      )
      const deeper = yield* instructions({ maxImportDepth: 3 })
      assert.strictEqual((yield* deeper.resolve({ cwd: root })).documents.at(-1)?.content, 'end')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a project file importing outside the workspace is skipped unless externalImports is allowed; global files may', () =>
    Effect.gen(function* () {
      const root = yield* tree({
        'outside.md': 'outside',
        'home/.config/notrecode/AGENTS.md': 'global @~/notes.md',
        'home/notes.md': 'notes',
        'repo/.git/HEAD': '',
        'repo/AGENTS.md': 'project @../outside.md @~/notes.md',
      })
      const home = `${root}/home`
      // The fixture's global root is the Linux layout (`~/.config/notrecode`): b5f383529623 made the default follow this
      // runtime's platform, so the test names the platform whose layout it plants and asserts.
      const strict = yield* instructions({ home, platform: 'linux' })
      const listed = yield* strict.list({ cwd: `${root}/repo` })
      assert.deepStrictEqual(
        listed.entries.map(entry => [entry.path.slice(root.length + 1), entry.status._tag]),
        [
          ['home/.config/notrecode/AGENTS.md', 'Loaded'],
          ['home/notes.md', 'Loaded'],
          ['repo/AGENTS.md', 'Loaded'],
          ['outside.md', 'Skipped'],
        ],
      )
      const open = yield* instructions({ home, platform: 'linux', externalImports: 'allow' })
      assert.include(
        (yield* open.resolve({ cwd: `${root}/repo` })).documents.map(document => document.content),
        'outside',
      )
    }).pipe(Effect.provide(platform)),
  )
})

describe('applyTo', () => {
  const rules = {
    '.git/HEAD': '',
    'AGENTS.md': 'always',
    '.claude/rules/api.md': '---\npaths:\n  - "src/api/**/*.ts"\n---\napi rule',
    '.claude/rules/web.md': "---\napplyTo: 'src/web/**, *.{css,scss}'\n---\nweb rule",
    '.claude/rules/everywhere.md': "---\napplyTo: '**'\n---\neverywhere",
    '.claude/rules/pinned.md': "---\napplyTo: 'never/**'\nalwaysApply: true\ndescription: pinned rule\n---\npinned",
    'src/api/AGENTS.md': "---\napplyTo: '*.test.ts'\n---\napi tests only",
  }

  it.effect('filters rules to touched paths, relative to the directory owning the rule', () =>
    Effect.gen(function* () {
      const root = yield* tree(rules)
      const service = yield* instructions()
      const contents = (paths: ReadonlyArray<string>) =>
        service.resolve({ cwd: root, paths }).pipe(Effect.map(resolved => resolved.documents.map(document => document.content)))

      assert.deepStrictEqual(yield* contents([]), ['always', 'everywhere', 'pinned'])
      assert.deepStrictEqual(yield* contents(['src/api/users/get.ts']), ['always', 'api rule', 'everywhere', 'pinned'])
      assert.deepStrictEqual(yield* contents(['src/api/users.test.ts']), ['always', 'api rule', 'everywhere', 'pinned', 'api tests only'])
      assert.deepStrictEqual(yield* contents(['styles/site.scss']), ['always', 'everywhere', 'pinned', 'web rule'])

      const resolved = yield* service.resolve({ cwd: root, paths: ['src/api/users/get.ts'] })
      const api = resolved.documents[1]
      assert.deepStrictEqual(api?.matched, { pattern: 'src/api/**/*.ts', path: `${root}/src/api/users/get.ts` })
      assert.deepStrictEqual(api?.applyTo, ['src/api/**/*.ts'])
      assert.include(api === undefined ? '' : describeReason(api), 'applyTo src/api/**/*.ts matched')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('list shows filtered rules as NotApplicable, with their frontmatter', () =>
    Effect.gen(function* () {
      const root = yield* tree(rules)
      const service = yield* instructions()
      const listed = yield* service.list({ cwd: root })
      const byName = new Map(listed.entries.map(entry => [entry.path.slice(root.length + 1), entry]))
      assert.strictEqual(byName.get('.claude/rules/api.md')?.status._tag, 'NotApplicable')
      assert.deepStrictEqual(byName.get('.claude/rules/web.md')?.applyTo, ['src/web/**', '*.{css,scss}'])
      assert.strictEqual(byName.get('.claude/rules/pinned.md')?.description, 'pinned rule')
      assert.strictEqual(byName.get('.claude/rules/pinned.md')?.status._tag, 'Loaded')
    }).pipe(Effect.provide(platform)),
  )
})

describe('cache', () => {
  const old = Date.UTC(2026, 0, 1)
  const oldDate = new Date(old)

  it.effect('reuses a parse while mtime and size hold, and rereads after an edit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({ '.git/HEAD': '', 'AGENTS.md': 'first' })
      yield* fs.utimes(`${root}/AGENTS.md`, oldDate, oldDate)
      yield* TestClock.setTime(old + 60_000)
      const service = yield* instructions()
      const fromCache = service.list({ cwd: root }).pipe(Effect.map(listed => listed.entries.map(entry => entry.fromCache)))

      assert.deepStrictEqual(yield* fromCache, [false])
      assert.deepStrictEqual(yield* fromCache, [true])

      yield* write(root, { 'AGENTS.md': 'second, longer' })
      const edited = yield* service.list({ cwd: root })
      assert.deepStrictEqual(
        edited.entries.map(entry => entry.fromCache),
        [false],
      )
      assert.deepStrictEqual(
        (yield* service.resolve({ cwd: root })).documents.map(document => document.content),
        ['second, longer'],
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a same-size edit within the racy window of the read is not hidden by an unchanged mtime', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({ '.git/HEAD': '', 'AGENTS.md': 'aaaa' })
      yield* fs.utimes(`${root}/AGENTS.md`, oldDate, oldDate)
      yield* TestClock.setTime(old + 500)
      const service = yield* instructions()
      assert.deepStrictEqual(
        (yield* service.resolve({ cwd: root })).documents.map(document => document.content),
        ['aaaa'],
      )
      yield* write(root, { 'AGENTS.md': 'bbbb' })
      yield* fs.utimes(`${root}/AGENTS.md`, oldDate, oldDate)
      assert.deepStrictEqual(
        (yield* service.resolve({ cwd: root })).documents.map(document => document.content),
        ['bbbb'],
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a deleted file disappears and a new nested file appears without a restart', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({ '.git/HEAD': '', 'AGENTS.md': 'root', 'pkg/x.ts': '' })
      const service = yield* instructions()
      const contents = service.resolve({ cwd: root, paths: ['pkg/x.ts'] }).pipe(Effect.map(resolved => resolved.documents.map(document => document.content)))
      assert.deepStrictEqual(yield* contents, ['root'])
      yield* write(root, { 'pkg/AGENTS.md': 'pkg' })
      assert.deepStrictEqual(yield* contents, ['root', 'pkg'])
      yield* fs.remove(`${root}/AGENTS.md`)
      assert.deepStrictEqual(yield* contents, ['pkg'])
    }).pipe(Effect.provide(platform)),
  )
})
