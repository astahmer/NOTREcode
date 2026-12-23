import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Layer } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import { Stores } from '../../../tooling/cache/store.ts'
import { cacheGet, cachePut } from '@notrecode/cache/contracts'
import { cachePlugin } from '@notrecode/cache'
import { CacheConsultUnavailable, consultChecks, passKey } from '../src/cache-consult.ts'

/**
 * The gate's half of the shared result cache: a batch that gates a stacked tree consults `cache.get` for each check and
 * skips the ones a trusted machine already proved for exactly that tree. The passes here are written by
 * `tooling/cache`'s own `Stores.sign`, so the entry bytes and their signature are the writer's, not a fixture's: a
 * verifier whose byte order drifts from the prototype fails these tests.
 */

/** A fresh SQLite file per file: the rows one test writes are never another's. */
const database = temporaryDatabase('integration-queue-cache-consult.db')

/** A second store for the test that breaks its own table, so no other test reads a dropped one. */
const brokenDatabase = temporaryDatabase('integration-queue-cache-consult-broken.db')

/** The real signing and hashing layers: this suite never stubs a signature. */
const crypto = Layer.mergeAll(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)), Digest.layerWebCrypto)

const services = Layer.mergeAll(NodeServices.layer, database, crypto)

/** The stacked tree the batch gated: the tree id the queue read off the stack's tip. */
const treeHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

/** Another stacked tree: a different stack of entries. */
const otherTree = 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

/** When the pass was earned. A fixed instant, so the note's text is stable. */
const at = '2026-11-29T09:00:00.000Z'

type Machine = {
  readonly name: string
  readonly seed: string
  readonly publicKey: string
}

/** A machine with a key of its own: the seed stays on it, the public half is what `trusted-keys.json` enrols. */
const machine = (name: string) =>
  Effect.map(Stores.generateSigner(), generated => ({ name, seed: generated.seed, publicKey: generated.publicKey }) satisfies Machine)

/** A pass written the way `tooling/cache` writes one: this project's entry document, signed over its fixed field order. */
const writePass = (kernel: KernelShape, input: { readonly treeHash: string; readonly checkId: string; readonly machine: Machine; readonly ok?: boolean }) =>
  Effect.gen(function* () {
    const key = yield* passKey({ treeHash: input.treeHash, checkId: input.checkId })
    const signed = yield* Stores.sign({
      entry: { version: 1, key, task: input.checkId, ok: input.ok ?? true, millis: 1_200, at, log: 'passed' },
      signer: Stores.signerFromSeed(input.machine),
    })
    yield* kernel.invoke(cachePut, { key, body: JSON.stringify(signed) })

    return key
  })

const consult = (
  kernel: KernelShape,
  input: { readonly treeHash?: string; readonly checks: ReadonlyArray<string>; readonly trusted: ReadonlyArray<Machine> },
) =>
  consultChecks({
    kernel,
    treeHash: input.treeHash ?? treeHash,
    checks: input.checks,
    trusted: input.trusted.map(entry => ({ name: entry.name, publicKey: entry.publicKey })),
  }).pipe(Effect.provide(crypto))

describe('the integration queue consults the shared cache', () => {
  it.effect('skips a check a signed pass already proved for this stacked tree, and names it in the report', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([cachePlugin()])
      const m1 = yield* machine('m1')
      yield* writePass(kernel, { treeHash, checkId: 'typecheck', machine: m1 })
      const consulted = yield* consult(kernel, { checks: ['typecheck', 'lint'], trusted: [m1] })
      assert.deepStrictEqual(consulted.cached, [{ checkId: 'typecheck', signer: 'm1', at }], 'the pass counts: a listed key signed these bytes')
      assert.deepStrictEqual(consulted.run, ['lint'], 'only the check with no pass runs')
      assert.isNull(consulted.trouble)
      assert.match(consulted.note ?? '', /typecheck \(signed by m1, 2026-11-29T09:00:00.000Z\) came from the shared cache/u)
    }).pipe(Effect.provide(services)),
  )

  it.effect('an identical second batch reads the passes the first one proved instead of rerunning every check', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([cachePlugin()])
      const m1 = yield* machine('m1')
      const checks = ['typecheck', 'lint', 'regen-check']
      for (const checkId of checks) yield* writePass(kernel, { treeHash, checkId, machine: m1 })
      const first = yield* consult(kernel, { checks, trusted: [m1] })
      const second = yield* consult(kernel, { checks, trusted: [m1] })
      assert.deepStrictEqual(second.run, [], 'a second batch on the same stacked tree runs no check')
      assert.deepStrictEqual(
        second.cached.map(pass => pass.checkId),
        checks,
        'every check comes back from the cache, in declared order',
      )
      assert.deepStrictEqual(second, first, 'the same tree and the same passes answer the same way twice')
      assert.match(second.note ?? '', /typecheck .*lint .*regen-check .*came from the shared cache: the gate skipped them/u)
    }).pipe(Effect.provide(services)),
  )

  it.effect('a pass for another tree, an untrusted key, a tampered body, a failure or no signature never counts', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([cachePlugin()])
      const m1 = yield* machine('m1')
      const stranger = yield* machine('stranger')
      const key = yield* writePass(kernel, { treeHash, checkId: 'typecheck', machine: m1 })

      assert.deepStrictEqual(
        (yield* consult(kernel, { treeHash: otherTree, checks: ['typecheck'], trusted: [m1] })).cached,
        [],
        'a pass belongs to the tree it ran on',
      )
      assert.deepStrictEqual((yield* consult(kernel, { checks: ['typecheck'], trusted: [stranger] })).cached, [], 'a key nobody enrolled signs nothing')

      const stored = yield* kernel.invoke(cacheGet, { key })
      const body = stored?.body ?? ''
      yield* kernel.invoke(cachePut, { key, body: body.replace('passed', 'passed after editing the log') })
      assert.deepStrictEqual((yield* consult(kernel, { checks: ['typecheck'], trusted: [m1] })).cached, [], 'an edited field breaks the signature')

      yield* writePass(kernel, { treeHash, checkId: 'typecheck', machine: m1, ok: false })
      assert.deepStrictEqual((yield* consult(kernel, { checks: ['typecheck'], trusted: [m1] })).cached, [], 'a failure is never served as a pass')

      yield* kernel.invoke(cachePut, { key, body: JSON.stringify({ version: 1, key, task: 'typecheck', ok: true, millis: 1, at, log: 'passed' }) })
      assert.deepStrictEqual(
        (yield* consult(kernel, { checks: ['typecheck'], trusted: [m1] })).cached,
        [],
        'an unsigned entry counts only for the machine that wrote it, which a gate never trusts',
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect('a kernel with no cache plugin runs every check and keeps the entry note silent', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([])
      const m1 = yield* machine('m1')
      const consulted = yield* consult(kernel, { checks: ['typecheck', 'lint'], trusted: [m1] })
      assert.deepStrictEqual(consulted.cached, [])
      assert.deepStrictEqual(consulted.run, ['typecheck', 'lint'], 'no cache is not a reason to skip a check')
      assert.isNull(consulted.note, 'a note says which checks came from the cache; none did, so there is nothing to say')
      assert.isNull(consulted.trouble, 'no cache plugin is a configuration, not a trouble the note has to carry')
    }).pipe(Effect.provide(services)),
  )

  it.effect('a tree hash the queue could not read is refused with what to pass instead', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([cachePlugin()])
      const m1 = yield* machine('m1')
      const refused = yield* Effect.flip(
        consultChecks({ kernel, treeHash: '  ', checks: ['typecheck'], trusted: [{ name: m1.name, publicKey: m1.publicKey }] }).pipe(Effect.provide(crypto)),
      )
      assert.instanceOf(refused, CacheConsultUnavailable)
      assert.match(refused.hint, /tree/u, 'the refusal names the input a caller has to supply')
    }).pipe(Effect.provide(services)),
  )

  it.effect('a cache that cannot be read runs every check and reports the trouble once', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([cachePlugin()]).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, brokenDatabase, crypto)))
      const m1 = yield* machine('m1')
      const sql = yield* SqlClient.SqlClient
      yield* sql`DROP TABLE cache_entries`
      const consulted = yield* consult(kernel, { checks: ['typecheck', 'lint'], trusted: [m1] })
      assert.deepStrictEqual(consulted.run, ['typecheck', 'lint'], 'a cache that cannot answer never skips a check')
      assert.isNull(consulted.note)
      assert.match(consulted.trouble ?? '', /cache/u, 'the caller logs what went wrong instead of going quiet')
    }).pipe(Effect.provide(Layer.mergeAll(services, brokenDatabase))),
  )
})
