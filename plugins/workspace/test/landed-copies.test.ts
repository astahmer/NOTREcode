import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { makeJj, type Jj } from '../src/jj.ts'
import { makeLandedCopies } from '../src/landed-copies.ts'

/**
 * The landed-copy rule on real jj repositories: a same-title copy on the base is landed when its change matches the
 * candidate on every source path the candidate touched. Regenerated/derived paths and paths only the copy changed are
 * ignored; a generated-only candidate needs the whole change to match; a different edit on a source path stays to land.
 */
const timeout = 90_000

const scratch = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landed-copies-' })
    const jj = yield* makeJj({
      environment: { JJ_CONFIG: '/dev/null', JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' },
    })
    const write = (file: string, text: string) =>
      Effect.gen(function* () {
        const full = path.join(root, file)
        yield* fs.makeDirectory(path.dirname(full), { recursive: true })
        yield* fs.writeFileString(full, text)
      })
    yield* jj.text(['git', 'init'], { cwd: root })
    yield* write('src/app.ts', 'const app = 1\n')
    yield* write('VISION.md', 'vision one\n')
    yield* write('docs/reference/commands.md', 'generated one\n')
    yield* write('apps/web/src/bundle-size.ts', 'export const webBudgets = { entryGzipBytes: 100, initialGzipBytes: 200 } as const\n')
    yield* write('apps/web/artifacts/capture-stamps/panel.app.txt', 'stamp one\n')
    yield* jj.text(['describe', '-m', 'base'], { cwd: root })
    yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: root })
    yield* jj.text(['new'], { cwd: root })
    const commitIdOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), output => output.trim())
    const landed = (candidates: ReadonlyArray<{ readonly commitId: string; readonly subject: string }>) =>
      makeLandedCopies(jj)({ cwd: root, base: 'main', candidates })

    return { root, jj, write, commitIdOf, landed }
  })

// Concurrent: each case waits on the `jj` processes of a repository of its own.
describe.concurrent('landed copies', () => {
  it.live(
    'the 63-chain shape: copies that folded regenerated paths and copy-only edits all hide',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        const candidates: Array<{ readonly commitId: string; readonly subject: string }> = []
        // Six, because the rule compares four candidates at a time.
        for (let index = 0; index < 6; index += 1) {
          const subject = `feat: app change ${String(index)}`
          const source = `const app = ${String(index + 2)}\n`
          yield* jj.text(['new', 'main', '-m', subject], { cwd: root })
          yield* write('src/app.ts', source)
          candidates.push({ commitId: yield* commitIdOf('@'), subject })
          yield* jj.text(['new', 'main', '-m', subject], { cwd: root })
          yield* write('src/app.ts', source)
          yield* write('docs/reference/commands.md', `generated copy ${String(index)}\n`)
          yield* write('apps/web/src/bundle-size.ts', `export const webBudgets = { entryGzipBytes: 100, initialGzipBytes: ${String(200 + index)} } as const\n`)
          yield* write('apps/web/artifacts/capture-stamps/panel.app.txt', `stamp copy ${String(index)}\n`)
          yield* write('VISION.md', `vision one\ncopy-only line ${String(index)}\n`)
          yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        }
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed(candidates)
        assert.sameMembers(
          [...copies],
          candidates.map(candidate => candidate.commitId),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a different edit on a candidate source path stays visible',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'const app = 2\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'const app = 3\n')
        yield* write('docs/reference/commands.md', 'generated different copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'feat: app change' }])
        assert.deepStrictEqual([...copies], [])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a generated-only candidate requires the whole change to match, so a different regenerated output stays pending',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated candidate\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated other copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'chore: regenerate commands' }])
        assert.deepStrictEqual([...copies], [])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a generated-only candidate whose whole change matches is still landed',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated same\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated same\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'chore: regenerate commands' }])
        assert.deepStrictEqual([...copies], [candidate])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a second read compares nothing again, and a base that moved on compares only what it gained',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'feat: landed'], { cwd: root })
        yield* write('src/app.ts', 'const app = 2\n')
        const landedCandidate = { commitId: yield* commitIdOf('@'), subject: 'feat: landed' }
        yield* jj.text(['new', 'main', '-m', 'feat: open'], { cwd: root })
        yield* write('src/open.ts', 'open one\n')
        const openCandidate = { commitId: yield* commitIdOf('@'), subject: 'feat: open' }
        const land = (subject: string, file: string, text: string) =>
          Effect.gen(function* () {
            yield* jj.text(['new', 'main', '-m', subject], { cwd: root })
            yield* write(file, text)
            yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
            return yield* commitIdOf('main')
          })
        const oldCopy = yield* land('feat: landed', 'src/app.ts', 'const app = 2\n')
        yield* land('feat: open', 'src/other-work.ts', 'same title, another change\n')

        // The real jj, with the commands that read a change written down.
        const compared: Array<string> = []
        const watched: Jj = {
          ...jj,
          text: (args, options) => {
            if (args[0] === 'interdiff' || args.some(arg => arg.includes('self.diff()'))) compared.push(args.join(' '))
            return jj.text(args, options)
          },
        }
        const landedCopies = makeLandedCopies(watched)
        const read = Effect.map(landedCopies({ cwd: root, base: 'main', candidates: [landedCandidate, openCandidate] }), copies => [...copies])
        assert.deepStrictEqual(yield* read, [landedCandidate.commitId])
        assert.isAbove(compared.length, 0)

        compared.length = 0
        assert.deepStrictEqual(yield* read, [landedCandidate.commitId])
        yield* land('chore: unrelated', 'src/other.ts', 'other\n')
        assert.deepStrictEqual(yield* read, [landedCandidate.commitId])
        assert.deepStrictEqual(compared, [])

        const newCopy = yield* land('feat: open', 'src/open.ts', 'open one\n')
        assert.sameMembers(yield* read, [landedCandidate.commitId, openCandidate.commitId])
        assert.isTrue(compared.some(command => command.includes(newCopy)))
        assert.isFalse(compared.some(command => command.includes(oldCopy)))
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a copy whose change lists more than 64 KB of files is still found, and so is every answer past the memory limit',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf } = yield* scratch()
        const files = Array.from({ length: 300 }, (_, index) => `src/${'long-name-'.repeat(15)}${String(index)}.ts`)
        const change = Effect.forEach(files, file => write(file, 'moved\n'), { concurrency: 16, discard: true })
        yield* jj.text(['new', 'main', '-m', 'refactor: wide'], { cwd: root })
        yield* change
        const wide = { commitId: yield* commitIdOf('@'), subject: 'refactor: wide' }
        yield* jj.text(['new', 'main', '-m', 'feat: small'], { cwd: root })
        yield* write('src/app.ts', 'const app = 2\n')
        const small = { commitId: yield* commitIdOf('@'), subject: 'feat: small' }
        yield* jj.text(['new', 'main', '-m', 'feat: small'], { cwd: root })
        yield* write('src/app.ts', 'const app = 2\n')
        yield* jj.text(['new', '-m', 'refactor: wide'], { cwd: root })
        yield* change
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })

        const landedCopies = makeLandedCopies(jj, undefined, 1)
        const read = landedCopies({ cwd: root, base: 'main', candidates: [wide, small] })
        assert.sameMembers([...(yield* read)], [wide.commitId, small.commitId])
        assert.sameMembers([...(yield* read)], [wide.commitId, small.commitId])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
