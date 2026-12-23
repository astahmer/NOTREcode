import { Host } from '@notrecode/host'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { buildKey, builtAtOf, relationOf } from '../src/shared-server/build-id.ts'
import { daemonEnvironment, envKey } from '../src/shared-server/environment.ts'
import { readSharedServerSetting, sharedServerMode } from '../src/shared-server/setting.ts'
import {
  claimStartLock,
  decodeServerFile,
  discardSlot,
  homeKey,
  listSlots,
  type ServerFile,
  slotPaths,
  slotReadiness,
  writeAtomic,
} from '../src/shared-server/slot.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

const platform = NodeServices.layer

const server = (overrides: Partial<ServerFile> = {}): ServerFile => ({
  schema: 2,
  pid: 4242,
  url: 'http://127.0.0.1:7351/?project=%2Fhome%2Fme%2Fproject',
  build: 'b1',
  builtAt: 1_700_000_000_000,
  envKey: 'e1',
  startedAt: 1_700_000_000_100,
  ...overrides,
})

describe('shared server slot', () => {
  it('gives the daemon only the allowlist and every NOTRECODE_* variable, never the shared server’s own', () => {
    assert.deepStrictEqual(
      daemonEnvironment({
        PATH: 'p',
        FOO: 'x',
        NOTRECODE_SECRET_A: 's',
        NOTRECODE_SHARED_SERVER: 'off',
        NOTRECODE_SHARED_SERVER_IDLE_MS: '1500',
        LC_ALL: 'C',
        TERM_SESSION_ID: 't',
      }),
      { PATH: 'p', NOTRECODE_SECRET_A: 's', LC_ALL: 'C' },
    )
  })

  it.effect('keys an environment by its NOTRECODE_* values only: 16 hex, order and PATH ignored, another secret set or key splits the slot', () =>
    Effect.gen(function* () {
      const key = new Uint8Array(32).fill(7)
      const first = yield* envKey({ key, env: { PATH: '/a', NOTRECODE_SECRET_A: 's', NOTRECODE_SECRET_B: 't' } })
      assert.match(first, /^[\da-f]{16}$/)
      assert.strictEqual(yield* envKey({ key, env: { NOTRECODE_SECRET_B: 't', NOTRECODE_SECRET_A: 's', PATH: '/b' } }), first, 'order and PATH do not matter')
      assert.strictEqual(
        yield* envKey({ key, env: { PATH: '/a', NOTRECODE_SECRET_A: 's', NOTRECODE_SECRET_B: 't', NOTRECODE_SHARED_SERVER: 'off' } }),
        first,
        'the server’s own variables are not secrets and never split a slot',
      )
      assert.notStrictEqual(yield* envKey({ key, env: { NOTRECODE_SECRET_A: 'other' } }), first, 'a changed secret is another slot')
      assert.notStrictEqual(
        yield* envKey({ key: new Uint8Array(32).fill(8), env: { PATH: '/a', NOTRECODE_SECRET_A: 's', NOTRECODE_SECRET_B: 't' } }),
        first,
        'another home key is another slot',
      )
    }),
  )

  it.effect('creates <home>/servers/key once, 32 bytes, readable by its owner only', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const first = yield* homeKey(dirs.home)
        assert.strictEqual(first.length, 32)
        const file = path.join(dirs.home, 'servers', 'key')
        assert.strictEqual(Number((yield* fs.stat(file)).mode) & 0o777, 0o600)
        assert.deepStrictEqual(yield* homeKey(dirs.home), first, 'a second call returns the same bytes')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it('decodes a schema 2 server file and refuses one without a pid or with an older schema', () => {
    const valid = server()
    assert.deepStrictEqual(Option.getOrThrow(decodeServerFile(valid)), valid)
    assert.isTrue(Option.isNone(decodeServerFile({ ...valid, pid: undefined })), 'a pid names the process to connect to or stop')
    assert.isTrue(Option.isNone(decodeServerFile({ ...valid, schema: 1 })), 'schema 1 is another layout')
  })

  it('lets NOTRECODE_SHARED_SERVER win over the file, ignores a bogus value, and defaults to auto', () => {
    assert.strictEqual(sharedServerMode({ env: 'attach', file: 'auto' }), 'attach')
    assert.strictEqual(sharedServerMode({}), 'auto')
    assert.strictEqual(sharedServerMode({ env: 'bogus', file: 'off' }), 'off')
  })

  it.effect('reads cli.sharedServer from <home>/config.json, falling back to auto', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        assert.strictEqual(yield* readSharedServerSetting({ home: dirs.home }), 'auto', 'no config file yet')
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), '{"cli":{"sharedServer":"off"}}')
        assert.strictEqual(yield* readSharedServerSetting({ home: dirs.home }), 'off')
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), '{"cli":{"sharedServer":"sometimes"}}')
        assert.strictEqual(yield* readSharedServerSetting({ home: dirs.home }), 'auto', 'an invalid value never blocks the REPL')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('names one slot directory and its files under <home>/servers/<build>-<envKey>', () =>
    Effect.gen(function* () {
      const dirs = yield* Effect.scoped(scratch)
      const path = yield* Path.Path
      const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
      const directory = path.join(dirs.home, 'servers', 'b1-e1')
      assert.strictEqual(paths.directory, directory)
      assert.strictEqual(paths.serverFile, path.join(directory, 'server.json'))
      assert.strictEqual(paths.token, path.join(directory, 'token'))
      assert.strictEqual(paths.serverLock, path.join(directory, 'server.lock'))
      assert.strictEqual(paths.startLock, path.join(directory, 'start.lock'))
      assert.strictEqual(paths.log, path.join(directory, 'server.log'))
      assert.strictEqual(paths.draining, path.join(directory, 'draining'))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('claims start.lock once, reports busy to a second caller, and takes a lock whose pid died', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        yield* fs.makeDirectory(paths.directory, { recursive: true })
        assert.strictEqual(yield* claimStartLock({ paths, pid: host.pid, now: 1_000 }), 'owned')
        assert.strictEqual(yield* claimStartLock({ paths, pid: host.pid, now: 1_000 }), 'busy', 'the live pid holds it')
        yield* fs.writeFileString(paths.startLock, JSON.stringify({ pid: 999_999, at: 1_000 }))
        assert.strictEqual(yield* claimStartLock({ paths, pid: host.pid, now: 1_000 }), 'owned', 'a dead pid is a stale lock')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('holds a start.lock whose body has not landed yet: no terminal claims a start another one is writing', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        yield* fs.makeDirectory(paths.directory, { recursive: true })
        // What an exclusive open leaves for as long as its write takes: the name exists, the body does not.
        yield* fs.writeFileString(paths.startLock, '')
        yield* fs.utimes(paths.startLock, new Date(1_000), new Date(1_000))
        assert.strictEqual(yield* slotReadiness({ paths, now: 1_500 }), 'starting', 'a starter is between its open and its body')
        assert.strictEqual(yield* claimStartLock({ paths, pid: host.pid, now: 1_500 }), 'busy', 'the other terminal owns this start')
        assert.strictEqual(yield* fs.readFileString(paths.startLock), '', 'and its lock is left alone')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('takes a start.lock whose body never landed once it is past the grace, like one whose pid died', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        yield* fs.makeDirectory(paths.directory, { recursive: true })
        yield* fs.writeFileString(paths.startLock, '')
        yield* fs.utimes(paths.startLock, new Date(2_000), new Date(2_000))
        assert.strictEqual(yield* slotReadiness({ paths, now: 10_000 }), 'failed', 'no starter has written a body for 8 s')
        assert.strictEqual(yield* claimStartLock({ paths, pid: host.pid, now: 10_000 }), 'owned', 'a starter that died mid-write leaves a free lock')
        assert.strictEqual(JSON.parse(yield* fs.readFileString(paths.startLock)).pid, host.pid, 'the claim is whole on disk')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('writes server.json atomically and owner-only, leaving no temporary file', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        yield* fs.makeDirectory(paths.directory, { recursive: true })
        yield* writeAtomic({ file: paths.serverFile, text: '{"schema":2}' })
        assert.strictEqual(yield* fs.readFileString(paths.serverFile), '{"schema":2}')
        assert.strictEqual(Number((yield* fs.stat(paths.serverFile)).mode) & 0o777, 0o600)
        assert.deepStrictEqual(yield* fs.readDirectory(paths.directory), ['server.json'])
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('lists the decodable slots of one envKey, skipping undecodable ones', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const write = (build: string, envKey: string, text: string) =>
          Effect.gen(function* () {
            const paths = yield* slotPaths({ home: dirs.home, build, envKey })
            yield* fs.makeDirectory(paths.directory, { recursive: true })
            yield* fs.writeFileString(paths.serverFile, text)

            return paths
          })
        const first = yield* write('b1', 'e1', JSON.stringify(server({ pid: 1 })))
        const second = yield* write('b2', 'e1', JSON.stringify(server({ pid: 2, build: 'b2' })))
        yield* write('b3', 'other', JSON.stringify(server({ pid: 3 })))
        const stale = yield* write('b4', 'e1', '{"schema":1,"pid":4}')
        const slots = yield* listSlots({ home: dirs.home, envKey: 'e1' })
        assert.deepStrictEqual(slots.map(slot => slot.server.pid).sort(), [1, 2])
        assert.deepStrictEqual(slots.map(slot => slot.paths.directory).sort(), [first.directory, second.directory].sort())
        assert.isFalse(
          slots.some(slot => slot.paths.directory === stale.directory),
          'an undecodable slot is not a candidate',
        )
        assert.isAbove((yield* fs.stat(path.join(dirs.home, 'servers'))).mtime?.toString().length ?? 0, 0)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('calls a slot ready from server.json, starting from a live start.lock, and failed otherwise', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const paths = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        assert.strictEqual(yield* slotReadiness({ paths, now: 1_000 }), 'failed', 'nothing wrote anything: nobody is starting it')
        yield* fs.makeDirectory(paths.directory, { recursive: true })
        yield* fs.writeFileString(paths.startLock, JSON.stringify({ pid: host.pid, at: 1_000 }))
        assert.strictEqual(yield* slotReadiness({ paths, now: 1_000 }), 'starting', 'a live starter is worth waiting for')
        yield* writeAtomic({ file: paths.serverFile, text: JSON.stringify(server()) })
        assert.strictEqual(yield* slotReadiness({ paths, now: 1_000 }), 'ready')
        yield* writeAtomic({ file: paths.serverFile, text: '{"schema":2}' })
        assert.strictEqual(yield* slotReadiness({ paths, now: 1_000 }), 'starting', 'a half-written server.json is not ready')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.effect('discards a slot no terminal may attach to, leaving its neighbours alone', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const gone = yield* slotPaths({ home: dirs.home, build: 'b1', envKey: 'e1' })
        const kept = yield* slotPaths({ home: dirs.home, build: 'b2', envKey: 'e1' })
        yield* fs.makeDirectory(gone.directory, { recursive: true })
        yield* fs.writeFileString(gone.serverFile, JSON.stringify(server()))
        yield* fs.makeDirectory(kept.directory, { recursive: true })
        yield* discardSlot(gone)
        assert.isFalse(yield* fs.exists(gone.directory))
        assert.isTrue(yield* fs.exists(kept.directory))
      }),
    ).pipe(Effect.provide(platform)),
  )

  it('reads the build time out of a bundled build id, and none out of a source checkout id', () => {
    const builtAt = 1_700_000_000_000
    assert.strictEqual(builtAtOf(`${builtAt.toString(36)}-0a1b2c3d`), builtAt)
    assert.isUndefined(builtAtOf('source-0123456789abcdef'))
    assert.isUndefined(builtAtOf('nonsense'))
  })

  /**
   * What `notre serve` decides from: the build a home already serves, against the one the command runs. Only two stamped
   * builds are ordered; everything else is `different` and may not be read as `older`.
   */
  it('orders two stamped builds, and calls anything else different', () => {
    const olderAt = 1_700_000_000_000
    const newerAt = 1_700_000_060_000
    const older = `${olderAt.toString(36)}-0a1b2c3d`
    const newer = `${newerAt.toString(36)}-0a1b2c3d`
    assert.strictEqual(relationOf({ mine: older, theirs: older }), 'same')
    assert.strictEqual(relationOf({ mine: newer, theirs: older }), 'older', 'the running one is an older build')
    assert.strictEqual(relationOf({ mine: older, theirs: newer }), 'newer', 'the running one is newer than this CLI')
    assert.strictEqual(relationOf({ mine: 'source-0123456789abcdef', theirs: older }), 'different', 'a source run has no build time')
    assert.strictEqual(relationOf({ mine: older, theirs: undefined }), 'different', 'a record written before the stamp existed')
    assert.strictEqual(relationOf({ mine: older, theirs: 'nonsense' }), 'different')
    assert.strictEqual(relationOf({ mine: newer, theirs: newer }), 'same')
  })

  it.effect('keys a source checkout by the hash of its root when the bundle injected no build id', () =>
    Effect.gen(function* () {
      const key = yield* buildKey
      assert.match(key, /^source-[\da-f]{16}$/u, 'sources never claim a release build id')
    }).pipe(Effect.provide(platform)),
  )
})
