import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Redacted, Ref, Result, type Scope } from 'effect'
import { addCommand, keychainBackend } from '../src/keychain.ts'

/**
 * The macOS keychain, against the real `/usr/bin/security`: opt-in (`NOTRECODE_TEST_KEYCHAIN=1`) so a normal run never
 * writes to this person's keychain, and always under a `notrecode-test-<hex>` service, deleted when the test ends.
 */
const optedIn = globalThis.process.env['NOTRECODE_TEST_KEYCHAIN'] === '1'
const absent =
  globalThis.process.platform === 'darwin'
    ? optedIn
      ? false
      : 'the macOS keychain test writes real items: set NOTRECODE_TEST_KEYCHAIN=1 to run it'
    : 'the macOS keychain exists only on darwin'

/** The value the round trip stores: no output, error or argv of this store may contain it. */
const value = 'sk-keychain-test-never-printed'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 20_000)

/**
 * A scratch home (for the names index) and a `notrecode-test-<hex>` service. `cleanup` deletes every alias the test wrote;
 * it runs from `Effect.ensuring` rather than a scope finalizer, because deleting spawns `security` and a scope that is
 * closing refuses new child processes.
 */
const session = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-keychain-' })
  const namespace = `notrecode-test-${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  const backend = yield* keychainBackend({ home, namespace })
  const written = yield* Ref.make<ReadonlyArray<string>>([])

  const remove = backend.remove
  const store = (alias: string, secret: string) =>
    Effect.gen(function* () {
      const set = backend.set
      if (set === undefined) return yield* Effect.die('the keychain backend is writable')
      yield* Ref.update(written, aliases => [...aliases, alias])
      return yield* set({ alias, value: Redacted.make(secret) })
    })
  const cleanup =
    remove === undefined
      ? Effect.void
      : Ref.get(written).pipe(Effect.flatMap(aliases => Effect.forEach(aliases, alias => Effect.ignore(remove(alias)), { concurrency: 1 })))
  return { namespace, backend, store, cleanup }
})

describe.skipIf(absent)('the macOS keychain backend', () => {
  live('stores, reads, lists and deletes a value under a test-only service, and says where', () =>
    Effect.gen(function* () {
      const { namespace, backend, store, cleanup } = yield* session
      yield* Effect.gen(function* () {
        const probe = yield* backend.probe
        assert.strictEqual(probe.state, 'ready', `the login keychain is unlocked on this machine: ${String(probe.next)}`)
        assert.include(probe.location, namespace)

        const stored = yield* store('NOTRECODE_TEST_ALIAS', value)
        assert.include(stored.location, namespace)

        const read = yield* backend.get('NOTRECODE_TEST_ALIAS')
        assert.isTrue(Option.isSome(read))
        assert.strictEqual(Option.isSome(read) ? Redacted.value(read.value) : '', value)
        assert.include(yield* backend.names, 'NOTRECODE_TEST_ALIAS')

        const remove = backend.remove
        if (remove === undefined) return yield* Effect.die('the keychain backend is writable')
        assert.isTrue(yield* remove('NOTRECODE_TEST_ALIAS'))
        assert.isTrue(Option.isNone(yield* backend.get('NOTRECODE_TEST_ALIAS')))
        assert.notInclude(yield* backend.names, 'NOTRECODE_TEST_ALIAS')
        // Deleting again is not an error: the item is already gone.
        assert.isFalse(yield* remove('NOTRECODE_TEST_ALIAS'))
      }).pipe(Effect.ensuring(cleanup))
    }),
  )

  live('gives back an OAuth-sized token whole, and one with quotes and backslashes', () =>
    Effect.gen(function* () {
      const { backend, store, cleanup } = yield* session
      yield* Effect.gen(function* () {
        // 128 characters is where the prompt of `security … -w` cut a value without an error.
        for (const secret of ['a'.repeat(129), `Bearer ${'aB3-_.'.repeat(600)}`, String.raw`a b"c\d'e $x {"k":"v\n"}\ `]) {
          yield* store('NOTRECODE_TEST_LONG', secret)
          const read = yield* backend.get('NOTRECODE_TEST_LONG')
          assert.isTrue(Option.isSome(read) && Redacted.value(read.value) === secret, `a ${String(secret.length)} character value reads back whole`)
        }
      }).pipe(Effect.ensuring(cleanup))
    }),
  )

  live('refuses a value it cannot hold, names the file store and keeps the stored one', () =>
    Effect.gen(function* () {
      const { backend, store, cleanup } = yield* session
      yield* Effect.gen(function* () {
        yield* store('NOTRECODE_TEST_REFUSED', value)
        const refused = yield* Effect.flip(store('NOTRECODE_TEST_REFUSED', 'x'.repeat(5000)))
        assert.include(refused.hint, 'secret-stores.writeTo file')
        const read = yield* backend.get('NOTRECODE_TEST_REFUSED')
        assert.strictEqual(Option.isSome(read) ? Redacted.value(read.value) : '', value)
      }).pipe(Effect.ensuring(cleanup))
    }),
  )
})

describe('the keychain write command', () => {
  const commandOf = (secret: string) => addCommand({ namespace: 'notrecode-test', alias: 'TOKEN', value: Redacted.make(secret) })

  it('carries the whole value, quoted, behind a redacted line', () => {
    const token = 'a'.repeat(1500)
    const command = commandOf(token)
    assert.isTrue(Result.isSuccess(command))
    if (Result.isFailure(command)) return
    assert.strictEqual(Redacted.value(command.success), `add-generic-password -U -s "notrecode-test" -a "TOKEN" -l "notrecode TOKEN" -w "${token}"`)
    assert.notInclude(String(command.success), token)
  })

  it('refuses what the keychain would cut or give back changed', () => {
    const room = 4096 - 1 - `add-generic-password -U -s "notrecode-test" -a "TOKEN" -l "notrecode TOKEN" -w ""`.length
    assert.isTrue(Result.isSuccess(commandOf('a'.repeat(room))))
    for (const secret of ['a'.repeat(room + 1), 'two\nlines', 'clé']) assert.isTrue(Result.isFailure(commandOf(secret)))
  })
})
