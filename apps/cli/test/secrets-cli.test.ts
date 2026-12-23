import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The value a person pipes in: no stdout, stderr, `--json` document or error may ever contain it. */
const pasted = 'sk-test-123-never-printed'

/** The store the file backend writes in a scratch home, and the text it holds. */
const storeFile = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const file = path.join(dirs.home, 'secrets', 'store.json')
    return {
      path: file,
      exists: fs.exists(file),
      text: fs.readFileString(file),
      mode: Effect.map(fs.stat(file), info => info.mode & 0o777),
    }
  })

/**
 * A scratch installation that stores keys in the plain file, whatever this machine's keyring can do: the test asserts the
 * file and its 0600 mode, and never writes a real keychain item.
 */
const useFileStore = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const document = { plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } } }
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify(document, null, 2))
  })

const set = (
  dirs: Scratch,
  args: ReadonlyArray<string>,
  options: { readonly stdin?: string; readonly terminal?: boolean; readonly lines?: ReadonlyArray<string> } = {},
) => runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'set', ...args], ...options })

/** Every way a run can print something, in one string: the claim "the value appears nowhere" checks all of them. */
const everything = (result: CliResult) =>
  `${result.output}\n${result.stdout}\n${result.stderr}\n${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`

/**
 * `notre secrets`: a pasted key goes to this machine's store from a terminal prompt or stdin, never from a flag, and the
 * command says which backend took it and where that backend keeps it. The value is a sentinel no output may contain.
 */
describe('notre secrets', () => {
  live(
    'stores a piped value in the file backend, says where, and prints it nowhere',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* useFileStore(dirs)
        const stored = yield* set(dirs, ['--for', 'anthropic'], { stdin: `${pasted}\n` })
        assert.isTrue(stored.success, everything(stored))
        // Where the key went: the reference to configure, the backend and the file itself.
        assert.include(stored.stdout, 'secret:ANTHROPIC_API_KEY')
        assert.include(stored.stdout, 'store.json')
        assert.notInclude(everything(stored), pasted)

        const file = yield* storeFile(dirs)
        assert.isTrue(yield* file.exists)
        assert.strictEqual(yield* file.mode, 0o600, 'the file store is 0600, never group or world readable')
        assert.include(yield* file.text, 'ANTHROPIC_API_KEY')

        // The bare command lists what this installation references, in the exposure's own rendering.
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets'] })
        assert.isTrue(listed.success, everything(listed))
        assert.include(listed.stdout, 'ANTHROPIC_API_KEY')
        assert.include(listed.stdout, 'NOTRECODE_SECRET_ANTHROPIC_API_KEY')
        assert.include(listed.stdout, 'set')
        assert.notInclude(everything(listed), pasted)

        // The same claim through the generated reads: neither the rows nor the backends report carries a value.
        const rows = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--json', 'secrets'] })
        assert.isTrue(rows.success, everything(rows))
        assert.include(rows.stdout, '"alias": "ANTHROPIC_API_KEY"')
        assert.notInclude(rows.stdout, pasted)
        const backends = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--json', 'secrets', 'backends'] })
        assert.isTrue(backends.success, everything(backends))
        assert.include(backends.stdout, '"writeTo": "file"')
        assert.notInclude(backends.stdout, pasted)
      }),
    // Five CLI boots on a fresh home (SQLite, the built-ins, the generated table): 90 s covers a loaded runner.
    90_000,
  )

  live(
    'offers no value flag and refuses an empty key',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'set', '--help'] })
        assert.isTrue(help.success, everything(help))
        // A value on the command line would land in `ps` and the shell's history: the only channel is a prompt or stdin.
        assert.include(help.stdout.toLowerCase(), 'stdin', 'the help says how the value arrives')
        assert.notInclude(help.stdout, '--value', 'a value flag would put the key in ps and shell history')

        const refused = yield* set(dirs, ['--value', pasted], { stdin: `${pasted}\n` })
        assert.isFalse(refused.success, 'a value flag does not exist')
        assert.notInclude(everything(refused), pasted)

        // An empty stdin is refused with the way to pass one, never stored as an empty key.
        const empty = yield* set(dirs, ['--for', 'openai'], { stdin: '' })
        assert.isFalse(empty.success, 'an empty value is not a key')
        assert.include(`${empty.failure?.hint ?? ''}`, 'stdin')
      }),
    // Three CLI boots and one help render on a fresh home: 60 s covers a loaded runner.
    60_000,
  )

  live(
    'removes a stored alias only with --yes, then the store no longer holds it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* useFileStore(dirs)
        const stored = yield* set(dirs, ['K'], { stdin: `${pasted}\n` })
        assert.isTrue(stored.success, everything(stored))

        const unconfirmed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'remove', 'K'] })
        assert.isFalse(unconfirmed.success, 'removal is destructive: it needs an explicit confirmation')
        assert.include(`${unconfirmed.failure?.hint ?? ''}`, '--yes')

        const removed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'remove', 'K', '--yes'] })
        assert.isTrue(removed.success, everything(removed))
        assert.include(removed.stdout, 'K')
        assert.notInclude(yield* (yield* storeFile(dirs)).text, pasted)
        assert.notInclude(everything(removed), pasted)
      }),
    // Three CLI boots on a fresh home: 60 s covers a loaded runner.
    60_000,
  )

  live('reads its empty state as what is missing and the one command that fills it, and its stores as a table', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* useFileStore(dirs)
      // Nothing references a secret yet: two lines, the subject and the command, not a sentence about resolution.
      const empty = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets'] })
      assert.isTrue(empty.success, everything(empty))
      assert.strictEqual(empty.stdout.trimEnd(), 'no secret references\nnext: notre config set <key> secret:ALIAS')
      assert.notInclude(empty.stdout, '\t')

      // The stores in one column each, the ones that take a write, where they keep values, and the paste target.
      const backends = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'backends'] })
      assert.isTrue(backends.success, everything(backends))
      // One literal space after the id column, so an id that fills the column never runs into the writes cell.
      assert.match(backends.stdout, /^BACKEND {7}WRITES {2}STATE {4}WHERE$/mu, backends.stdout)
      assert.match(backends.stdout, /^file +yes +ready +.*store\.json \(plain text, 0600\)$/mu, backends.stdout)
      assert.include(backends.stdout, 'a new key is written to file')
      assert.notInclude(backends.stdout, '\t')
      // `--json` is the same report it always was: the rendering is text, never the data.
      const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['secrets', 'backends', '--json'] })
      assert.include(json.stdout, '"writeTo": "file"')
      assert.notInclude(json.stdout, 'BACKEND')
    }),
  )
})
