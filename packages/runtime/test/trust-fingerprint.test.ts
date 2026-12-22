import { TrustError, TrustLevel } from '@notrecode/runtime-contracts/services'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { FileStamp, FileStamps } from '@notrecode/host'
import { Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { makeProjectTrust } from '../src/index.ts'
import { environment } from './harness.ts'

/** The trust walk is the only thing under test: no runtime, no plugin host, no SQLite. */
const report = (options: { readonly home: string; readonly project: string }) =>
  Effect.gen(function* () {
    const trust = yield* makeProjectTrust({ home: options.home, policy: { default: 'ask', reaskOnChange: true } })
    return yield* trust.status(options.project)
  }).pipe(Effect.provide(Digest.layerWebCrypto))

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-trust-fingerprint-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const notrecode = path.join(project, '.notrecode')
  yield* fs.makeDirectory(path.join(notrecode, 'plugins'), { recursive: true })

  return { root, home, project, notrecode }
})

/** The fixture boots the trust store alone under the heap cap: a `.notrecode/` a cloned repo controls. */
const fixture = new URL('./fixtures/trust-heap-boot.ts', import.meta.url).pathname

const TrustBoot = Schema.Struct({
  fingerprint: Schema.String,
  status: TrustLevel,
  files: Schema.Array(Schema.String),
  large: Schema.Array(Schema.String),
})
const decodeBoot = Schema.decodeUnknownEffect(Schema.fromJsonString(TrustBoot))

const runBoot = (options: { readonly home: string; readonly project: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path
      const handle = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ['--max-old-space-size=256', fixture, options.home, options.project], {
          cwd: path.join(import.meta.dirname, '..'),
          extendEnv: true,
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      const [stdout, stderr, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 3 },
      )

      return { stdout, stderr, code: Number(code) }
    }),
  )

describe('project trust fingerprint', () => {
  it.effect('hashes raw bytes, fingerprints a large file by its size, mtime and edges, and a symlink by its target path', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      yield* fs.writeFileString(path.join(dirs.notrecode, 'config.json'), '{}')
      // A binary file that does not decode: [0xff, 0xfe] and [0xfd, 0xfe] both decode to the same replacement characters,
      // so a fingerprint taken over decoded text cannot tell them apart.
      yield* fs.writeFile(path.join(dirs.notrecode, 'binary.dat'), Uint8Array.from([0xff, 0xfe]))
      const large = path.join(dirs.notrecode, 'large.bin')
      yield* fs.writeFileString(large, 'x')
      yield* fs.truncate(large, 8 * 1024 * 1024)
      yield* fs.symlink('/usr/bin', path.join(dirs.notrecode, 'bin'))
      yield* fs.symlink('/etc/hosts', path.join(dirs.notrecode, 'hosts'))

      const first = yield* report(dirs)
      assert.deepStrictEqual(first.loads.large, ['large.bin'], 'a file above the cap is listed as large')
      assert.include(first.loads.files, 'large.bin')
      assert.include(first.loads.files, 'bin')
      assert.include(first.loads.files, 'hosts')
      assert.isFalse(
        first.loads.files.some(file => file.startsWith('bin/') || file.startsWith('usr/')),
        'a symlinked directory is listed by path, never walked',
      )

      yield* fs.writeFile(path.join(dirs.notrecode, 'binary.dat'), Uint8Array.from([0xfd, 0xfe]))
      const second = yield* report(dirs)
      assert.notStrictEqual(second.fingerprint, first.fingerprint, 'two different byte strings that decode alike hash differently')

      yield* fs.remove(path.join(dirs.notrecode, 'bin'))
      yield* fs.symlink('/usr/local/bin', path.join(dirs.notrecode, 'bin'))
      const third = yield* report(dirs)
      assert.notStrictEqual(third.fingerprint, second.fingerprint, 'a retargeted symlink changes the fingerprint')
    }).pipe(Effect.provide(environment({}))),
  )

  it.effect('callers asking at once share one fingerprint, and a later caller takes a new one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const names = ['config.json', 'a.txt', 'b.txt', 'plugins/x.plugin.ts']
      yield* Effect.forEach(names, name => fs.writeFileString(path.join(dirs.notrecode, name), '{}'), { discard: true })
      let reads = 0
      const counting = FileSystem.FileSystem.of({
        ...fs,
        readFile: file => {
          if (file.startsWith(dirs.notrecode)) reads += 1
          return fs.readFile(file)
        },
      })
      const trust = yield* makeProjectTrust({ home: dirs.home, policy: { default: 'ask', reaskOnChange: true } }).pipe(
        Effect.provide(Digest.layerWebCrypto),
        Effect.provideService(FileSystem.FileSystem, counting),
      )

      const reports = yield* Effect.all(
        Array.from({ length: 8 }, () => trust.status(dirs.project)),
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(reads, names.length, 'eight callers at once hash each file once')
      assert.strictEqual(new Set(reports.map(each => each.fingerprint)).size, 1)

      yield* trust.status(dirs.project)
      assert.strictEqual(reads, names.length * 2, 'a caller after the shared one finished reads the files again')
    }).pipe(Effect.provide(environment({}))),
  )

  describe('file hash memo', () => {
    /** A project of four files, a trust store that counts each read of them, and the files' fixed mtime. */
    const counted = (options: { readonly racyWindowMillis: number; readonly stamps?: Layer.Layer<never> }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const names = ['config.json', 'a.txt', 'b.txt', 'plugins/x.plugin.ts']
        const fixedMtime = new Date('2020-01-01T00:00:00Z')
        yield* Effect.forEach(
          names,
          name => Effect.andThen(fs.writeFileString(path.join(dirs.notrecode, name), '{}'), fs.utimes(path.join(dirs.notrecode, name), fixedMtime, fixedMtime)),
          { discard: true },
        )
        const reads = { count: 0 }
        const counting = FileSystem.FileSystem.of({
          ...fs,
          readFile: file => {
            if (file.startsWith(dirs.notrecode)) reads.count += 1
            return fs.readFile(file)
          },
        })
        const trust = yield* makeProjectTrust({
          home: dirs.home,
          policy: { default: 'ask', reaskOnChange: true },
          racyWindowMillis: options.racyWindowMillis,
        }).pipe(Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, options.stamps ?? Layer.empty)), Effect.provideService(FileSystem.FileSystem, counting))

        return { trust, dirs, names, reads, fixedMtime, file: path.join(dirs.notrecode, 'a.txt') }
      })

    it.live('a second fingerprint of an unchanged project hashes no file', () =>
      Effect.gen(function* () {
        const { trust, dirs, names, reads } = yield* counted({ racyWindowMillis: 0 })
        const first = yield* trust.status(dirs.project)
        assert.strictEqual(reads.count, names.length)
        const second = yield* trust.status(dirs.project)
        assert.strictEqual(reads.count, names.length, 'the second call hashes 0 files')
        assert.strictEqual(second.fingerprint, first.fingerprint)
      }).pipe(Effect.provide(environment({}))),
    )

    it.live('a stamp ahead of the wall clock is granularity, not an edit: no racy window reuses the hashes', () =>
      Effect.gen(function* () {
        const real = yield* FileStamp
        // The wall clock the racy window is measured against is read to the millisecond, stamps are not, and Linux
        // stamps from a coarse clock that runs up to a tick ahead of it: a file written a moment ago can look 50 ms old.
        const ahead = Layer.succeed(FileStamp, {
          stamp: file => real.stamp(file).pipe(Effect.map(Option.map(stamp => ({ ...stamp, ctimeNs: stamp.ctimeNs + 50_000_000n })))),
        })
        const { trust, dirs, names, reads } = yield* counted({ racyWindowMillis: 0, stamps: ahead })
        yield* trust.status(dirs.project)
        yield* trust.status(dirs.project)
        assert.strictEqual(reads.count, names.length, 'a stamp the truncated clock has not reached yet is reused')
      }).pipe(Effect.provide(environment({}))),
    )

    it.live('an edit that sets the mtime back (touch -r) still changes the fingerprint', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { trust, dirs, names, reads, fixedMtime, file } = yield* counted({ racyWindowMillis: 0 })
        const first = yield* trust.status(dirs.project)
        // Same size, same inode, same mtime to the nanosecond: only the ctime the write moved tells it apart.
        yield* fs.writeFileString(file, '[]')
        yield* fs.utimes(file, fixedMtime, fixedMtime)
        const second = yield* trust.status(dirs.project)
        assert.notStrictEqual(second.fingerprint, first.fingerprint)
        assert.strictEqual(reads.count, names.length + 1, 'only the edited file is hashed again')
      }).pipe(Effect.provide(environment({}))),
    )

    it.live('a file changed within the racy window of its hash is hashed again', () =>
      Effect.gen(function* () {
        const { trust, dirs, names, reads } = yield* counted({ racyWindowMillis: 60_000 })
        yield* trust.status(dirs.project)
        yield* trust.status(dirs.project)
        assert.strictEqual(reads.count, names.length * 2, 'files written a moment ago are never served from the memo')
      }).pipe(Effect.provide(environment({}))),
    )

    it.live('a host without file stamps hashes every file every time', () =>
      Effect.gen(function* () {
        const { trust, dirs, names, reads } = yield* counted({ racyWindowMillis: 0, stamps: FileStamps.layerNone })
        yield* trust.status(dirs.project)
        yield* trust.status(dirs.project)
        assert.strictEqual(reads.count, names.length * 2)
      }).pipe(Effect.provide(environment({}))),
    )
  })

  describe('one stat per entry', () => {
    /** Nested folders, links, a file above the hash cap and a declared plugin folder outside `.notrecode/`. */
    const project = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const outside = path.join(dirs.project, 'outside')
      yield* fs.makeDirectory(path.join(dirs.notrecode, 'deep', 'er'), { recursive: true })
      yield* fs.makeDirectory(outside, { recursive: true })
      yield* fs.writeFileString(path.join(dirs.notrecode, 'config.json'), JSON.stringify({ plugins: { directories: ['outside'] } }))
      yield* Effect.forEach(
        ['a.txt', 'deep/b.txt', 'deep/er/c.txt', 'plugins/x.plugin.ts'],
        name => fs.writeFileString(path.join(dirs.notrecode, name), name),
        {
          discard: true,
        },
      )
      yield* fs.writeFileString(path.join(outside, 'y.plugin.ts'), 'y')
      const large = path.join(dirs.notrecode, 'deep', 'large.bin')
      yield* fs.writeFileString(large, 'x')
      yield* fs.truncate(large, 8 * 1024 * 1024)
      yield* fs.symlink('/etc/hosts', path.join(dirs.notrecode, 'deep', 'hosts'))

      return dirs
    })

    it.live('with change stamps the walk reads in parallel and the fingerprint is byte-identical to the one without', () =>
      Effect.gen(function* () {
        const dirs = yield* project
        const withStamps = yield* report(dirs)
        const without = yield* report(dirs).pipe(Effect.provide(FileStamps.layerNone))
        assert.strictEqual(withStamps.fingerprint, without.fingerprint)
        assert.deepStrictEqual(withStamps.loads, without.loads)
      }).pipe(Effect.provide(environment({}))),
    )

    it.live('a fingerprint stats each entry once', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* project
        const real = yield* FileStamp
        const stats = { count: 0 }
        const counted = (file: string) => {
          if (file.startsWith(dirs.project)) stats.count += 1
        }
        const countingFs = FileSystem.FileSystem.of({
          ...fs,
          lstat: file => {
            counted(file)
            return fs.lstat(file)
          },
        })
        const countingStamps = {
          stamp: (file: string) => {
            counted(file)
            return real.stamp(file)
          },
        }
        const trust = yield* makeProjectTrust({ home: dirs.home, policy: { default: 'ask', reaskOnChange: true } }).pipe(
          Effect.provide(Digest.layerWebCrypto),
          Effect.provideService(FileSystem.FileSystem, countingFs),
          Effect.provideService(FileStamp, countingStamps),
        )
        yield* trust.status(dirs.project)
        // The walk: 3 folders and 7 files and links in .notrecode/, 1 plugin file in outside/, and one probe of the root for
        // stamps. Outside it, as before: config.json, the outside/ folder and the three hook files.
        assert.strictEqual(stats.count, 3 + 7 + 1 + 1 + 5)
      }).pipe(Effect.provide(environment({}))),
    )
  })

  it.effect(
    'refuses a .notrecode/ holding more files than the walk accepts, with a count and a recovery hint',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const extra = Array.from({ length: 513 }, (_, index) => `bulk-${index}.txt`)
        yield* Effect.forEach(extra, name => fs.writeFileString(path.join(dirs.notrecode, name), ''), { concurrency: 8 })

        const error = yield* Effect.flip(report(dirs))
        assert.instanceOf(error, TrustError)
        assert.include(error.reason, '513', 'the refusal names the count it saw')
        assert.include(error.reason, '512', 'and the cap it accepts')
        assert.include(error.hint, '.notrecode/', 'the hint says where to clean up')
      }).pipe(Effect.provide(environment({}))),
    15_000,
  )

  it.effect(
    'refuses plugin directories whose files take the fingerprint past the same count cap',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const outside = path.join(dirs.project, 'outside')
        yield* fs.makeDirectory(outside, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.notrecode, 'config.json'), JSON.stringify({ plugins: { directories: ['outside'] } }))
        const extra = Array.from({ length: 513 }, (_, index) => `bulk-${index}.plugin.ts`)
        yield* Effect.forEach(extra, name => fs.writeFileString(path.join(outside, name), ''), { concurrency: 8 })

        const error = yield* Effect.flip(report(dirs))
        assert.instanceOf(error, TrustError)
        assert.include(error.reason, '514', 'the refusal counts the config file and the declared plugin files')
        assert.include(error.reason, '512')
        assert.include(error.hint, '.notrecode/', 'the hint says where to clean up')
      }).pipe(Effect.provide(environment({}))),
    15_000,
  )

  // Measured: a cold boot of the trust module graph takes 2.7 s on this machine, so the 2 s budget is not the claim here.
  it.live(
    'a project with a 300 MB sparse file and a symlink to /usr/bin boots the trust walk under a 256 MB heap cap',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(path.join(dirs.notrecode, 'config.json'), '{}')
        const big = path.join(dirs.notrecode, 'big.bin')
        yield* fs.writeFileString(big, 'x')
        yield* fs.truncate(big, 300 * 1024 * 1024)
        yield* fs.symlink('/usr/bin', path.join(dirs.notrecode, 'usr'))

        const boot = yield* runBoot(dirs)
        assert.strictEqual(boot.code, 0, `the capped boot exited ${boot.code}: ${boot.stderr}`)
        const result = yield* decodeBoot(boot.stdout).pipe(Effect.mapError(() => new Error(`the capped boot printed no report: ${boot.stderr}`)))
        assert.include(result.files, 'big.bin')
        assert.deepStrictEqual(result.large, ['big.bin'])
        assert.include(result.files, 'usr')
        assert.isFalse(
          result.files.some(file => file.startsWith('usr/')),
          'the symlink to /usr/bin is fingerprinted by path, never walked',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
