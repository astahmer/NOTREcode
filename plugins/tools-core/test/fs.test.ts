import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { ConfigProvider, Effect, Option } from 'effect'
import { fsEdit, fsGlob, fsGrep, fsRead, fsWrite, workspaceReadRoots, workspaceRoot } from '../src/contracts.ts'
import { agentIn, workspace } from './harness.ts'

const threadA = agentIn('thread-a')
const threadB = agentIn('thread-b')

describe('fs.read', () => {
  it.live('numbers lines, windows with offset and limit, reads from the end and says how to continue', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ files: { 'src/a.ts': 'one\ntwo\nthree\nfour\n' } })
      const all = yield* kernel.invoke(fsRead, { path: 'src/a.ts' })
      assert.strictEqual(all.content, '1: one\n2: two\n3: three\n4: four')
      assert.deepInclude(all, { totalLines: 4, startLine: 1, endLine: 4, note: null })
      const window = yield* kernel.invoke(fsRead, { path: 'src/a.ts', offset: 2, limit: 2 })
      assert.strictEqual(window.content, '2: two\n3: three')
      assert.include(window.note ?? '', 'continue with offset 4')
      assert.strictEqual((yield* kernel.invoke(fsRead, { path: 'src/a.ts', offset: -2 })).content, '3: three\n4: four')
      assert.include((yield* kernel.invoke(fsRead, { path: 'src/a.ts', offset: 9 })).note ?? '', 'the file has 4 lines')
    }),
  )

  it.live('shortens long lines and caps the window by bytes', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({
        tools: { limits: { lineChars: 5, readBytes: 20 } },
        files: { 'long.txt': `${'x'.repeat(12)}\nshort\nmore\nlines\n` },
      })
      const read = yield* kernel.invoke(fsRead, { path: 'long.txt' })
      assert.strictEqual(read.content.split('\n')[0], '1: xxxxx… (7 more characters)')
      assert.isBelow(read.endLine, 4)
      assert.include(read.note ?? '', 'shortened')
    }),
  )

  it.live('refuses binary files, directories and missing files with a recovery hint', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'dir/x.txt': 'x' } })
      yield* fs.writeFile(path.join(root, 'blob.bin'), new Uint8Array([1, 0, 2]))
      const binary = yield* Effect.flip(kernel.invoke(fsRead, { path: 'blob.bin' }))
      assert.strictEqual(binary._tag, 'BinaryFile')
      const directory = yield* Effect.flip(kernel.invoke(fsRead, { path: 'dir' }))
      assert.isTrue(directory._tag === 'NotAFile' && directory.hint.includes('fs.glob'))
      const missing = yield* Effect.flip(kernel.invoke(fsRead, { path: 'dir/y.txt' }))
      assert.isTrue(missing._tag === 'FileNotFound' && missing.hint.includes('fs.glob'))
    }),
  )

  it.live('refuses paths outside the workspace: parent traversal, foreign absolute paths and symbolic links', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'inside.txt': 'ok' } })
      assert.deepStrictEqual(yield* kernel.invoke(workspaceReadRoots, {}), { roots: [] })
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-outside-' })
      yield* fs.writeFileString(path.join(outside, 'secret.txt'), 'secret')
      yield* fs.symlink(outside, path.join(root, 'escape'))
      yield* fs.symlink(path.join(outside, 'missing.txt'), path.join(root, 'dangling.txt'))
      for (const target of ['../secret.txt', path.join(outside, 'secret.txt'), 'escape/secret.txt']) {
        const error = yield* Effect.flip(kernel.invoke(fsRead, { path: target }))
        assert.isTrue(error._tag === 'PathOutsideWorkspace' && error.hint.includes('inside'), target)
      }
      const write = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'dangling.txt', content: 'x' }))
      assert.strictEqual(write._tag, 'PathOutsideWorkspace')
      assert.isFalse(yield* fs.exists(path.join(outside, 'missing.txt')))
      assert.strictEqual((yield* kernel.invoke(fsRead, { path: path.join(root, 'inside.txt') })).content, '1: ok')
    }),
  )

  it.live('reads a file of a read root by its absolute path, but never its hidden top folders, a .env file or a write', () =>
    Effect.gen(function* () {
      const { fs, path } = yield* workspace()
      const other = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-other-project-' })
      yield* fs.makeDirectory(path.join(other, 'project/img'), { recursive: true })
      yield* fs.makeDirectory(path.join(other, '.ssh'))
      yield* fs.writeFileString(path.join(other, 'project/img/piece.txt'), 'piece')
      yield* fs.writeFileString(path.join(other, 'project/.env'), 'TOKEN=x')
      yield* fs.writeFileString(path.join(other, '.ssh/id_ed25519'), 'key')
      const { kernel, root } = yield* workspace({ tools: { readRoots: [`${other}/`] } })
      yield* fs.symlink(path.join(other, 'project'), path.join(root, 'linked'))
      assert.deepStrictEqual(yield* kernel.invoke(workspaceReadRoots, {}), { roots: [other] })

      const piece = path.join(other, 'project/img/piece.txt')
      const read = yield* kernel.invoke(fsRead, { path: piece })
      assert.strictEqual(read.content, '1: piece')
      assert.strictEqual((yield* kernel.invoke(fsRead, { path: 'linked/img/piece.txt' })).content, '1: piece')
      for (const target of [path.join(other, '.ssh/id_ed25519'), path.join(other, 'project/.env'), path.join(other, '..', 'elsewhere.txt')]) {
        const error = yield* Effect.flip(kernel.invoke(fsRead, { path: target }))
        assert.isTrue(error._tag === 'PathOutsideWorkspace' && error.hint.includes('readRoots'), target)
      }
      const write = yield* Effect.flip(kernel.invoke(fsWrite, { path: piece, content: 'changed' }))
      assert.isTrue(write._tag === 'PathOutsideWorkspace' && write.hint.includes('Only reads reach other folders'))
      assert.strictEqual(yield* fs.readFileString(piece), 'piece')
    }),
  )
  it.live('reads `~/…` in the home folder, as a shell would', () =>
    Effect.gen(function* () {
      const { fs, path } = yield* workspace()
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-home-' })
      yield* fs.makeDirectory(path.join(home, 'code/piece'), { recursive: true })
      yield* fs.writeFileString(path.join(home, 'code/piece/notes.txt'), 'piece')
      const { kernel } = yield* workspace({ tools: { readRoots: [home] } })
      const read = yield* kernel
        .invoke(fsRead, { path: '~/code/piece/notes.txt' })
        .pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: home } })))
      assert.strictEqual(read.content, '1: piece')
    }),
  )
})

describe('fs.write and fs.edit', () => {
  it.live('a new file needs no read; overwriting needs a read in this thread, and a fresh one after a change', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace()
      const created = yield* kernel.invoke(fsWrite, { path: 'nested/new.txt', content: 'v1\n' }).pipe(withInvocation(threadA))
      assert.deepStrictEqual(created, { path: 'nested/new.txt', bytes: 3, created: true })
      // The writer saw what it wrote, so it may overwrite at once.
      yield* kernel.invoke(fsWrite, { path: 'nested/new.txt', content: 'v2\n' }).pipe(withInvocation(threadA))
      const blind = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'nested/new.txt', content: 'b\n' }).pipe(withInvocation(threadB)))
      assert.isTrue(blind._tag === 'FileNotRead' && blind.reason === 'never-read' && blind.hint.includes('fs.read'))
      yield* kernel.invoke(fsRead, { path: 'nested/new.txt' }).pipe(withInvocation(threadB))
      yield* fs.writeFileString(path.join(root, 'nested/new.txt'), 'changed by someone else, longer\n')
      const stale = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'nested/new.txt', content: 'b\n' }).pipe(withInvocation(threadB)))
      assert.isTrue(stale._tag === 'FileNotRead' && stale.reason === 'changed-since-read')
      yield* kernel.invoke(fsRead, { path: 'nested/new.txt' }).pipe(withInvocation(threadB))
      assert.isFalse((yield* kernel.invoke(fsWrite, { path: 'nested/new.txt', content: 'b\n' }).pipe(withInvocation(threadB))).created)
    }),
  )

  it.live('without a receipt store a read is per process: an edit legal in one kernel is blind in another on the same workspace', () =>
    Effect.gen(function* () {
      // Process A: the thread reads the file and edits it, which is legal there.
      const first = yield* workspace({ files: { 'notes.txt': 'one\n' } })
      yield* first.kernel.invoke(fsRead, { path: 'notes.txt' }).pipe(withInvocation(threadA))
      yield* first.kernel.invoke(fsWrite, { path: 'notes.txt', content: 'two\n' }).pipe(withInvocation(threadA))
      assert.strictEqual(yield* first.fs.readFileString(`${first.root}/notes.txt`), 'two\n')

      // Process B: same workspace, no store, its own kernel and its own receipts, so the read there grants nothing here.
      // With the installation's store (`makeReadReceiptStore`, what the CLI and a server wire) the receipt is durable and
      // this edit applies; the agent-loop test `read-receipt-after-park.test.ts` proves that path.
      const second = yield* workspace({ root: first.root })
      const blind = yield* Effect.flip(second.kernel.invoke(fsWrite, { path: 'notes.txt', content: 'three\n' }).pipe(withInvocation(threadA)))
      assert.isTrue(blind._tag === 'FileNotRead' && blind.reason === 'never-read', 'a blind write is refused by design, not merged')
      assert.isTrue(blind._tag === 'FileNotRead' && blind.hint.includes('fs.read'), 'the refusal carries the re-read hint')
      assert.strictEqual(yield* second.fs.readFileString(`${second.root}/notes.txt`), 'two\n', 'nothing was written')

      // Reading in that process is what makes its edit legal.
      yield* second.kernel.invoke(fsRead, { path: 'notes.txt' }).pipe(withInvocation(threadA))
      assert.strictEqual((yield* second.kernel.invoke(fsWrite, { path: 'notes.txt', content: 'three\n' }).pipe(withInvocation(threadA))).created, false)
    }),
  )

  it.live('refuses a write when the file changed with the same size and mtime since it was read', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'same.txt': 'aaaa' } })
      const as = withInvocation(threadA)
      const absolute = path.join(root, 'same.txt')
      // A sub-millisecond mtime does not survive the utimes round trip, so pin a whole second first.
      const mtime = new Date(1_700_000_000_000)
      yield* fs.utimes(absolute, mtime, mtime)
      yield* kernel.invoke(fsRead, { path: 'same.txt' }).pipe(as)
      const before = yield* fs.stat(absolute)
      yield* fs.writeFileString(absolute, 'bbbb')
      yield* fs.utimes(absolute, mtime, mtime)
      const after = yield* fs.stat(absolute)
      assert.strictEqual(Number(after.size), Number(before.size), 'the size did not change')
      assert.strictEqual(Option.getOrThrow(after.mtime).getTime(), mtime.getTime(), 'the mtime was restored')

      const stale = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'same.txt', content: 'cc' }).pipe(as))
      assert.isTrue(stale._tag === 'FileNotRead' && stale.reason === 'changed-since-read', 'the content hash detects the change')
      assert.strictEqual(yield* fs.readFileString(absolute), 'bbbb', 'nothing was written')
    }),
  )

  it.live('edits apply in order and write once; a missing or ambiguous anchor writes nothing and names candidate lines', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'app.ts': 'const a = 1\nconst b = 1\nexport const total = a + b\n' } })
      const edit = (edits: ReadonlyArray<{ readonly old: string; readonly new: string; readonly replaceAll?: boolean }>) =>
        kernel.invoke(fsEdit, { path: 'app.ts', edits }).pipe(withInvocation(threadA))
      assert.strictEqual((yield* Effect.flip(edit([{ old: 'const a', new: 'let a' }])))._tag, 'FileNotRead')
      yield* kernel.invoke(fsRead, { path: 'app.ts' }).pipe(withInvocation(threadA))

      const ambiguous = yield* Effect.flip(edit([{ old: '= 1', new: '= 2' }]))
      assert.isTrue(ambiguous._tag === 'EditFailed' && ambiguous.kind === 'ambiguous')
      if (ambiguous._tag !== 'EditFailed') return
      assert.deepStrictEqual(ambiguous.lines, [1, 2])
      assert.include(ambiguous.hint, 'replaceAll')

      const missing = yield* Effect.flip(
        edit([
          { old: 'const a = 1', new: 'const a = 3' },
          { old: 'export const sum', new: 'x' },
        ]),
      )
      assert.isTrue(missing._tag === 'EditFailed' && missing.kind === 'missing' && missing.edit === 1)
      if (missing._tag !== 'EditFailed') return
      assert.deepStrictEqual(missing.candidates[0], { line: 3, text: 'export const total = a + b' })
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'app.ts')), 'const a = 1\nconst b = 1\nexport const total = a + b\n', 'nothing written')

      const done = yield* edit([
        { old: '= 1', new: '= 2', replaceAll: true },
        { old: 'export   const total =\n a + b', new: 'export const total = a * b' },
      ])
      assert.deepStrictEqual(done, { path: 'app.ts', exact: 2, fuzzy: 1 })
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'app.ts')), 'const a = 2\nconst b = 2\nexport const total = a * b\n')
    }),
  )

  it.live('fs.edit on a missing file points at fs.write', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace()
      const error = yield* Effect.flip(kernel.invoke(fsEdit, { path: 'nope.ts', edits: [{ old: 'a', new: 'b' }] }))
      assert.isTrue(error._tag === 'FileNotFound' && error.hint.includes('fs.write'))
    }),
  )
})

describe('fs.glob and fs.grep', () => {
  const files = {
    '.gitignore': 'dist/\n*.log\n!keep.log\n',
    'src/index.ts': 'export const answer = 42\n',
    'src/util.ts': 'export const helper = () => answer\n',
    'src/deep/inner.tsx': 'const Answer = 1\n',
    'src/deep/.gitignore': 'generated.ts\n',
    'src/deep/generated.ts': 'answer\n',
    'dist/index.js': 'answer\n',
    'debug.log': 'answer\n',
    'keep.log': 'answer\n',
    'node_modules/pkg/index.js': 'answer\n',
  }

  it.live('glob matches relative paths, skips gitignored files (nested rules and negation included) and caps results', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ files })
      assert.deepStrictEqual((yield* kernel.invoke(fsGlob, { pattern: '**/*.ts' })).paths, ['src/index.ts', 'src/util.ts'])
      assert.deepStrictEqual((yield* kernel.invoke(fsGlob, { pattern: '*.log' })).paths, ['keep.log'])
      assert.deepStrictEqual((yield* kernel.invoke(fsGlob, { pattern: '*.tsx', path: 'src/deep' })).paths, ['src/deep/inner.tsx'])
      assert.deepStrictEqual((yield* kernel.invoke(fsGlob, { pattern: '*', path: 'src/deep' })).paths, ['src/deep/.gitignore', 'src/deep/inner.tsx'])
      assert.deepStrictEqual(yield* kernel.invoke(fsGlob, { pattern: 'src/*', limit: 1 }), { paths: ['src/index.ts'], total: 2, truncated: true })
    }),
  )

  it.live('grep searches non-ignored text files with a regex, an include filter and case folding', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ files })
      const plain = yield* kernel.invoke(fsGrep, { pattern: 'answer' })
      assert.deepStrictEqual(
        plain.matches.map(match => `${match.path}:${match.line}`),
        ['keep.log:1', 'src/index.ts:1', 'src/util.ts:1'],
      )
      const folded = yield* kernel.invoke(fsGrep, { pattern: '^const \\w+', include: '*.tsx', ignoreCase: true })
      assert.deepStrictEqual(folded.matches, [{ path: 'src/deep/inner.tsx', line: 1, text: 'const Answer = 1' }])
      assert.deepStrictEqual((yield* kernel.invoke(fsGrep, { pattern: 'answer', path: 'src', limit: 1 })).total, 2)
      assert.strictEqual((yield* kernel.invoke(fsGrep, { pattern: 'answer', path: 'src/util.ts' })).matches.length, 1)
      const invalid = yield* Effect.flip(kernel.invoke(fsGrep, { pattern: '(' }))
      assert.isTrue(invalid._tag === 'InvalidPattern' && invalid.hint.includes('escape'))
    }),
  )
})

describe('workspace.root', () => {
  it.live('a thread started in a folder works in that folder; a label or no project keeps the installation root', () =>
    Effect.gen(function* () {
      const { kernel, root, fs, path } = yield* workspace({ files: { 'here.txt': 'installation' } })
      const project = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-project-' })
      yield* fs.writeFileString(path.join(project, 'here.txt'), 'project')
      const inProject = withInvocation(agentIn('thread-p', project))
      assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(inProject)).root, project)
      assert.strictEqual((yield* kernel.invoke(fsRead, { path: 'here.txt' }).pipe(inProject)).content, '1: project')
      assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(agentIn('thread-l', 'my-label')))).root, root)
      assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(threadA))).root, root)
    }),
  )
})
