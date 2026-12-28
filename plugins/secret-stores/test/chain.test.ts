import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import {
  backendSecretsLookup,
  registerSecretBackend,
  type SecretBackend,
  SecretBackendFailure,
  secretBackends,
  secretsBackendNames,
  secretsLookup,
  secretsRemove,
  secretsSet,
} from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets, SecretNotFound, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Redacted } from 'effect'
import { TestClock } from 'effect/testing'
import { fileBackend } from '../src/file.ts'
import { secretStoresPlugin } from '../src/plugin.ts'

/** A value no output, error or span may contain: the test's stand-in for a pasted API key. */
const sentinel = 'sk-sentinel-never-print-7c2e'

interface Session {
  readonly home: string
  readonly kernel: KernelShape
  readonly secrets: SecretsShape
}

/**
 * One kernel over a scratch home, with the runtime's real wiring: the environment first, then the secret-stores chain
 * (`backendSecretsLookup` over `secrets.lookup`, as `profiles.ts` builds it). `plugin: false` is today's env-only setup.
 * The backend list is the file store unless a test names others: the OS keychains are opt-in tests of their own, so a
 * normal run never writes a real keychain item.
 */
const session = (options: {
  readonly env?: Record<string, string>
  readonly backends?: ReadonlyArray<SecretBackend>
  readonly order?: ReadonlyArray<string>
  readonly writeTo?: string
  readonly plugin?: boolean
  /** A store another plugin registers through `registerSecretBackend`, as the vault integrations do. */
  readonly external?: SecretBackend
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-secret-stores-' })
    const external = options.external
    const kernel = yield* makeKernel([
      ...(options.plugin === false
        ? []
        : [
            secretStoresPlugin({
              home,
              platform: 'darwin',
              backends: options.backends ?? [yield* fileBackend({ home })],
              order: options.order,
              writeTo: options.writeTo,
            }),
          ]),
      ...(external === undefined
        ? []
        : [definePlugin({ id: 'fixture-external-store', version: '1.0.0', setup: Effect.succeed(registerSecretBackend(external)) })]),
    ])
    const lookup = backendSecretsLookup({ kernel: Effect.succeed(Option.some(kernel)) })
    const layer = layerEnvSecrets({ lookup }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.env ?? {}))))
    const secrets = yield* Effect.service(Secrets).pipe(Effect.provide(layer))

    return { home, kernel, secrets } satisfies Session
  }).pipe(Effect.provide(NodeServices.layer))

/** A backend whose every read succeeds, to test the order without touching a real store. */
const memoryBackend = (options: {
  readonly id: string
  readonly order: number
  readonly values?: Record<string, string>
  readonly failReads?: boolean
  /** `refuses`: the store takes no write. `shortens`: it takes the write and keeps only the first 8 characters. */
  readonly writes?: 'refuses' | 'shortens'
  readonly failRemoves?: boolean
}): SecretBackend => {
  const values = new Map(Object.entries(options.values ?? {}))
  const failure = new SecretBackendFailure({
    backend: options.id,
    message: 'the store could not be read',
    hint: `Unlock the ${options.id} store and retry.`,
  })
  return {
    id: options.id,
    label: options.id,
    kind: 'vault',
    order: options.order,
    platforms: ['darwin', 'linux', 'win32'],
    probe: Effect.succeed({ state: 'ready', location: `the ${options.id} store`, next: null }),
    get: alias => (options.failReads === true ? Effect.fail(failure) : Effect.succeed(Option.map(Option.fromNullishOr(values.get(alias)), Redacted.make))),
    names: options.failReads === true ? Effect.fail(failure) : Effect.succeed([...values.keys()]),
    set: input =>
      options.failReads === true || options.writes === 'refuses'
        ? Effect.fail(failure)
        : Effect.sync(() => {
            const value = Redacted.value(input.value)
            values.set(input.alias, options.writes === 'shortens' ? value.slice(0, 8) : value)
            return { location: `the ${options.id} store` }
          }),
    remove: alias =>
      options.failReads === true || options.failRemoves === true
        ? Effect.fail(failure)
        : Effect.sync(() => {
            const held = values.delete(alias)
            return held
          }),
  }
}

describe('the resolution chain', () => {
  it.effect('the environment wins over a key the file store holds', () =>
    Effect.gen(function* () {
      const stored = yield* session({ env: {} })
      yield* stored.kernel.invoke(secretsSet, { value: Redacted.make('from-file'), alias: 'K' })
      const { secrets } = yield* session({ env: { NOTRECODE_SECRET_K: 'from-env' } })
      const resolved = yield* secrets.resolve('secret:K')
      // The file store of this second session is empty on purpose: env alone proves the order is env first.
      assert.strictEqual(Redacted.value(resolved), 'from-env')
    }),
  )

  it.effect('a stored key resolves when the environment does not have it, and says which store', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({})
      yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K' })
      const resolved = yield* secrets.resolve('secret:K')
      assert.strictEqual(Redacted.value(resolved), sentinel)
      const looked = yield* kernel.invoke(secretsLookup, { alias: 'K' })
      assert.strictEqual(looked.store, 'file')
      assert.strictEqual(Redacted.value(looked.value ?? Redacted.make('')), sentinel)
      const backends = yield* kernel.invoke(secretBackends, {})
      assert.deepInclude(
        backends.backends.find(row => row.id === 'file'),
        { state: 'ready', writable: true, next: null },
      )
      assert.strictEqual(backends.writeTo, 'file')
    }),
  )

  it.effect('nothing has the key: the error names the command to run, never a value', () =>
    Effect.gen(function* () {
      const { secrets } = yield* session({})
      const error = yield* Effect.flip(secrets.resolve('secret:K'))
      assert.instanceOf(error, SecretNotFound)
      assert.include(error.hint, 'notre secrets set K')
      assert.include(error.variable, 'NOTRECODE_SECRET_K')
      // A missing key must not mention the value that is nowhere near it.
      assert.notInclude(error.message, sentinel)
    }),
  )

  it.effect('a missing key says whether every store was read: a locked or failing store leaves it unknown', () =>
    Effect.gen(function* () {
      const missingIn = (options: Parameters<typeof session>[0]) =>
        Effect.gen(function* () {
          const { secrets } = yield* session(options)
          const error = yield* Effect.flip(secrets.resolve('secret:K'))
          assert.instanceOf(error, SecretNotFound)

          return error.unreadable
        })
      const inState = (state: 'locked' | 'missing' | 'unsupported'): SecretBackend => ({
        ...memoryBackend({ id: 'other', order: 10 }),
        probe: Effect.succeed({ state, location: 'the other store', next: 'Make the other store ready.' }),
      })
      const readable = memoryBackend({ id: 'readable', order: 20 })
      assert.isUndefined(yield* missingIn({ backends: [readable] }))
      assert.isUndefined(yield* missingIn({ backends: [inState('missing'), readable] }))
      assert.isUndefined(yield* missingIn({ backends: [inState('unsupported'), readable] }))
      assert.isTrue(yield* missingIn({ backends: [inState('locked'), readable] }))
      assert.isTrue(yield* missingIn({ backends: [memoryBackend({ id: 'failing', order: 10, failReads: true }), readable] }))
      assert.isTrue(yield* missingIn({ plugin: false }), 'nobody asked the stores')
    }),
  )

  it.effect('with the plugin off, the environment is the whole chain: same result, same message', () =>
    Effect.gen(function* () {
      const { secrets } = yield* session({ plugin: false, env: { NOTRECODE_SECRET_K: 'from-env' } })
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'from-env')
      const error = yield* Effect.flip(secrets.resolve('secret:MISSING'))
      // Today's message is unchanged; only the hint beside it is new.
      assert.include(error.message, 'export NOTRECODE_SECRET_MISSING')
      assert.include(error.hint, 'notre secrets set MISSING')
    }),
  )
})

describe('secrets.set', () => {
  it.effect('stores the value, answers the reference, and the value appears in no op output', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({})
      const stored = yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K' })
      assert.deepInclude(stored, { alias: 'K', reference: 'secret:K', store: 'file' })
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), sentinel)
      for (const encoded of [
        yield* kernel.invokeEncoded('secrets.set', { value: sentinel, alias: 'K2' }),
        yield* kernel.invokeEncoded('secrets.backends', {}),
        yield* kernel.invokeEncoded('secrets.backend.names', { backend: 'file' }),
        yield* kernel.invoke(secretBackends, {}),
      ])
        assert.notInclude(JSON.stringify(encoded), sentinel)
      // The internal lookup carries the value to the runtime only: its output refuses to encode, so no transport sees it.
      const refused = yield* kernel.invokeEncoded('secrets.lookup', { alias: 'K' }).pipe(Effect.exit)
      assert.isTrue(refused._tag === 'Failure')
      assert.notInclude(JSON.stringify(refused), sentinel)
    }),
  )

  it.effect('an existing alias needs replace, and replace overwrites the stored value', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({})
      yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K' })
      const refused = yield* Effect.flip(kernel.invoke(secretsSet, { value: Redacted.make('second'), alias: 'K' }))
      assert.strictEqual(refused._tag, 'SecretExists')
      assert.include(refused.hint, 'replace')
      yield* kernel.invoke(secretsSet, { value: Redacted.make('second'), alias: 'K', replace: true })
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'second')
    }),
  )

  it.effect('for names the alias, and a taken name gets the next suffix', () =>
    Effect.gen(function* () {
      const { kernel } = yield* session({})
      const first = yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), for: 'anthropic' })
      assert.deepInclude(first, { alias: 'ANTHROPIC_API_KEY', reference: 'secret:ANTHROPIC_API_KEY' })
      const second = yield* kernel.invoke(secretsSet, { value: Redacted.make('another'), for: 'anthropic' })
      assert.strictEqual(second.alias, 'ANTHROPIC_API_KEY_2')
    }),
  )
})

describe('secrets.set with replace over several stores', () => {
  const held = (backend: SecretBackend) => Effect.map(backend.get('K'), value => Option.getOrNull(Option.map(value, Redacted.value)))
  const replace = (kernel: KernelShape) => kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K', replace: true })

  it.effect('moves the key: the new value is in the store new keys go to, and the others are cleared', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10 })
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const external = memoryBackend({ id: 'external', order: 30, values: { K: 'older' } })
      const { kernel, secrets } = yield* session({ backends: [target, other], writeTo: 'target', external })
      const stored = yield* replace(kernel)
      assert.strictEqual(stored.store, 'target')
      assert.deepStrictEqual([yield* held(target), yield* held(other), yield* held(external)], [sentinel, null, null])
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), sentinel)
    }),
  )

  it.effect('a refused write keeps the value every other store holds, and the message says so', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10, writes: 'refuses' })
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const { kernel, secrets } = yield* session({ backends: [target, other], writeTo: 'target' })
      const refused = yield* Effect.flip(replace(kernel))
      assert.strictEqual(yield* held(other), 'old')
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'old')
      assert.include(refused.message, 'the store could not be read')
      assert.include(refused.message, 'K was not replaced')
      assert.include(refused.message, 'other')
    }),
  )

  it.effect('a store that keeps something else than the new value is put back, and no other store is cleared', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10, writes: 'shortens' })
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const { kernel, secrets } = yield* session({ backends: [target, other], writeTo: 'target' })
      const refused = yield* Effect.flip(replace(kernel))
      assert.deepStrictEqual([yield* held(target), yield* held(other)], [null, 'old'])
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'old')
      assert.include(refused.message, 'K was not replaced')
      assert.notInclude(JSON.stringify(refused), sentinel.slice(0, 8))
    }),
  )

  it.effect('the only store gets its earlier value back when it did not keep the new one', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10, values: { K: 'old' }, writes: 'shortens' })
      const { kernel } = yield* session({ backends: [target] })
      const refused = yield* Effect.flip(replace(kernel))
      assert.strictEqual(yield* held(target), 'old')
      assert.include(refused.message, 'K was not replaced')
    }),
  )

  it.effect('an earlier value the store did not take back whole is reported as not put back', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10, values: { K: 'an-earlier-longer-value' }, writes: 'shortens' })
      const { kernel } = yield* session({ backends: [target] })
      const refused = yield* Effect.flip(replace(kernel))
      assert.include(refused.message, 'target could not be put back as it was')
      assert.notInclude(refused.message, 'the earlier value is still in')
      assert.notInclude(JSON.stringify(refused), 'an-earli')
    }),
  )

  it.effect('a store that says it cleared the wrong value and still holds it is reported as not put back', () =>
    Effect.gen(function* () {
      const target: SecretBackend = { ...memoryBackend({ id: 'target', order: 10, writes: 'shortens' }), remove: () => Effect.succeed(true) }
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const { kernel } = yield* session({ backends: [target, other], writeTo: 'target' })
      const refused = yield* Effect.flip(replace(kernel))
      assert.include(refused.message, 'target could not be put back as it was')
      assert.strictEqual(yield* held(other), 'old')
    }),
  )

  it.effect.each([
    { store: 'one that shortens', writes: 'shortens' as const, left: ['old', 'older'] },
    { store: 'a sound one', writes: undefined, left: [sentinel, null] },
  ])('a caller that goes away during the write leaves one whole value ($store)', ({ writes, left }) =>
    Effect.gen(function* () {
      const store = memoryBackend({ id: 'target', order: 10, values: { K: 'old' }, ...(writes === undefined ? {} : { writes }) })
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'older' } })
      const written = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const target: SecretBackend = {
        ...store,
        set: input =>
          (store.set?.(input) ?? Effect.die('no set')).pipe(Effect.tap(() => Effect.andThen(Deferred.succeed(written, undefined), Deferred.await(answer)))),
      }
      const { kernel } = yield* session({ backends: [target, other], writeTo: 'target' })
      const caller = yield* Effect.forkChild(Effect.exit(replace(kernel)))
      yield* Deferred.await(written)
      const gone = yield* Effect.forkChild(Fiber.interrupt(caller), { startImmediately: true })
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(gone)
      assert.deepStrictEqual([yield* held(target), yield* held(other)], left)
    }),
  )

  it.effect("a store's own time limit still ends a write that hangs", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const late = new SecretBackendFailure({ backend: 'target', message: 'target did not answer within 10s', hint: 'Retry.' })
      const target: SecretBackend = {
        ...memoryBackend({ id: 'target', order: 10, values: { K: 'old' } }),
        set: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(late) }),
          ),
      }
      const { kernel } = yield* session({ backends: [target] })
      const caller = yield* Effect.forkChild(Effect.flip(replace(kernel)))
      yield* Deferred.await(started)
      yield* TestClock.adjust('10 seconds')
      const refused = yield* Fiber.join(caller)
      assert.include(refused.message, 'did not answer within 10s')
      assert.include(refused.message, 'the earlier value is still in target')
    }),
  )

  it.effect('an earlier value the store can no longer read does not stop the replace', () =>
    Effect.gen(function* () {
      const store = memoryBackend({ id: 'target', order: 10, values: { K: 'unreadable' } })
      const unreadable = new SecretBackendFailure({ backend: 'target', message: 'the value could not be read', hint: 'Replace it.' })
      const target: SecretBackend = {
        ...store,
        get: alias =>
          Effect.flatMap(store.get(alias), value =>
            Option.isSome(value) && Redacted.value(value.value) === 'unreadable' ? Effect.fail(unreadable) : Effect.succeed(value),
          ),
      }
      const { kernel } = yield* session({ backends: [target] })
      yield* replace(kernel)
      assert.strictEqual(yield* held(target), sentinel)
    }),
  )

  it.effect('a store that reports a failure after it wrote is put back, so the message stays true', () =>
    Effect.gen(function* () {
      const store = memoryBackend({ id: 'target', order: 10 })
      const late = new SecretBackendFailure({ backend: 'target', message: 'the list of names could not be written', hint: 'Retry.' })
      const target: SecretBackend = { ...store, set: input => Effect.andThen(store.set?.(input) ?? Effect.void, Effect.fail(late)) }
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const { kernel, secrets } = yield* session({ backends: [target, other], writeTo: 'target' })
      const refused = yield* Effect.flip(replace(kernel))
      assert.include(refused.message, 'K was not replaced')
      assert.deepStrictEqual([yield* held(target), yield* held(other)], [null, 'old'])
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'old')
    }),
  )

  it.effect('a read that runs across a replace finds the key', () =>
    Effect.gen(function* () {
      const store = memoryBackend({ id: 'target', order: 10 })
      const other = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const during: Array<Effect.Effect<unknown>> = []
      // The replace runs whole between this store's answer to the reader and the reader's look at the next store.
      const target: SecretBackend = { ...store, get: alias => Effect.tap(store.get(alias), () => during.pop() ?? Effect.void) }
      const { kernel, secrets } = yield* session({ backends: [target, other], writeTo: 'target' })
      during.push(Effect.orDie(replace(kernel)))
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), sentinel)
      assert.strictEqual(yield* held(other), null)
    }),
  )

  it.effect('a store that refuses to be cleared leaves the new value stored, and the message names both', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 20 })
      const other = memoryBackend({ id: 'other', order: 10, values: { K: 'old' }, failRemoves: true })
      const { kernel } = yield* session({ backends: [target, other], writeTo: 'target' })
      const refused = yield* Effect.flip(replace(kernel))
      assert.deepStrictEqual([yield* held(target), yield* held(other)], [sentinel, 'old'])
      assert.include(refused.message, 'the new K is stored in target')
      assert.include(refused.message, 'other still holds the earlier one')
    }),
  )

  it.effect('a store that can never be cleared refuses the replace before anything is written', () =>
    Effect.gen(function* () {
      const target = memoryBackend({ id: 'target', order: 10 })
      const { remove: _remove, set: _set, ...readOnly } = memoryBackend({ id: 'other', order: 20, values: { K: 'old' } })
      const { kernel } = yield* session({ backends: [target, readOnly], writeTo: 'target' })
      yield* Effect.flip(replace(kernel))
      assert.deepStrictEqual([yield* held(target), yield* held(readOnly)], [null, 'old'])
    }),
  )
})

describe('secrets.remove', () => {
  it.effect('requires confirm, then deletes from the store that holds it', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({})
      yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K' })
      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded('secrets.remove', { alias: 'K' }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput')
      const removed = yield* kernel.invoke(secretsRemove, { alias: 'K', confirm: true })
      assert.deepInclude(removed, { alias: 'K', store: 'file' })
      assert.instanceOf(yield* Effect.flip(secrets.resolve('secret:K')), SecretNotFound)
      const absent = yield* Effect.flip(kernel.invoke(secretsRemove, { alias: 'K', confirm: true }))
      assert.instanceOf(absent, SecretNotFound)
    }),
  )

  it.effect('a store that cannot be read aborts the removal instead of reporting nothing stored', () =>
    Effect.gen(function* () {
      const { kernel } = yield* session({ backends: [memoryBackend({ id: 'broken', order: 10, failReads: true })] })
      const failure = yield* Effect.flip(kernel.invoke(secretsRemove, { alias: 'K', confirm: true }))
      assert.strictEqual(failure._tag, 'SecretBackendFailure')
      const names = yield* Effect.flip(kernel.invoke(secretsBackendNames, { backend: 'broken' }))
      assert.strictEqual(names._tag, 'SecretBackendFailure')
    }),
  )
})

describe('the declared order', () => {
  it.effect('the environment, then backends by their number, and the plugin option overrides that', () =>
    Effect.gen(function* () {
      const first = memoryBackend({ id: 'first', order: 10, values: { K: 'from-first' } })
      const second = memoryBackend({ id: 'second', order: 20, values: { K: 'from-second' } })
      const byNumber = yield* session({ backends: [second, first] })
      assert.strictEqual(Redacted.value(yield* byNumber.secrets.resolve('secret:K')), 'from-first')
      const byOption = yield* session({ backends: [second, first], order: ['second', 'first'] })
      assert.strictEqual(Redacted.value(yield* byOption.secrets.resolve('secret:K')), 'from-second')
      const report = yield* byOption.kernel.invoke(secretBackends, {})
      assert.deepStrictEqual(report.order, ['second', 'first'])
      assert.strictEqual(report.writeTo, 'second')
    }),
  )

  it.effect('writeTo sends a new key to the backend the config names', () =>
    Effect.gen(function* () {
      const first = memoryBackend({ id: 'first', order: 10 })
      const second = memoryBackend({ id: 'second', order: 20 })
      const { kernel } = yield* session({ backends: [first, second], writeTo: 'second' })
      const stored = yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'K' })
      assert.strictEqual(stored.store, 'second')
      const looked = yield* kernel.invoke(secretsLookup, { alias: 'K' })
      assert.strictEqual(looked.store, 'second')
    }),
  )
})

describe('a store another plugin registers', () => {
  it.effect('joins the chain in the declared order, and secrets.set reports it as the writable target', () =>
    Effect.gen(function* () {
      // The vault integrations register this way: rows through the report, reads through the backend seams. Before the
      // chain composed the report, these stores were listed by `secrets.backends` but never read.
      const external = memoryBackend({ id: 'external', order: 20, values: { K: 'from-external' } })
      const { kernel, secrets } = yield* session({ external })
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:K')), 'from-external')
      const report = yield* kernel.invoke(secretBackends, {})
      assert.deepStrictEqual(report.order, ['external', 'file'])
      assert.strictEqual(report.writeTo, 'external')
      assert.strictEqual((yield* kernel.invoke(secretsLookup, { alias: 'K' })).store, 'external')
      const stored = yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'OTHER' })
      assert.strictEqual(stored.store, 'external')
      assert.isTrue(Option.isSome(yield* external.get('OTHER')), 'the external store received the value')
      assert.strictEqual((yield* kernel.invoke(secretsLookup, { alias: 'OTHER' })).store, 'external')
    }),
  )

  it.effect('an unreadable one makes secrets.remove fail closed instead of reporting nothing stored', () =>
    Effect.gen(function* () {
      const external = memoryBackend({ id: 'external', order: 20, failReads: true })
      const { kernel } = yield* session({ external })
      const failure = yield* Effect.flip(kernel.invoke(secretsRemove, { alias: 'K', confirm: true }))
      assert.strictEqual(failure._tag, 'SecretBackendFailure')
      if (failure._tag !== 'SecretBackendFailure') return
      assert.include(failure.backend, 'external')
    }),
  )
})
