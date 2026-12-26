import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { aiAccountsPlugin } from '@notrecode/ai-accounts'
import { accountsAdd, accountsObserveRateLimits } from '@notrecode/ai-accounts/contracts'
import { KeyIdentities } from '@notrecode/federation'
import { fleetPlugin } from '@notrecode/fleet'
import { modelsInvoke } from '@notrecode/models/contracts'
import { usageCorrectCopies } from '@notrecode/runtime-contracts/usage'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { Effect, Exit, FileSystem, Layer, Schema, Stream } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { TestClock } from 'effect/testing'
import {
  poolsCreate,
  poolsExecute,
  poolsJoin,
  poolsLease,
  poolsLeases,
  poolsLedger,
  poolsOffer,
  poolsRank,
  poolsReceipts,
  poolsUse,
  ReceiptBody,
} from '../src/contracts.ts'
import { withLease } from '../src/index.ts'
import { as, ask, human, localInstallation } from './harness.ts'
import { makeTestCoordinator } from '@notrecode/fleet/testing'

const alice = human('alice')
const bob = human('bob')
const scriptedOffer = { capacity: { _tag: 'Model' as const, provider: 'scripted', model: 'scripted/*', billing: 'api' as const } }
const modelNeed = { _tag: 'Model' as const, model: 'scripted/default' }

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? JSON.stringify(exit.cause) : assert.fail('expected a failure'))

describe('pools', () => {
  it.effect('offer → lease → use → receipt: the call runs on the offer, the owner signs what usage.record measured', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      const pool = yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      assert.match(pool.resource ?? '', /^notre:\/\/z.+\/pool\/team$/)
      yield* kernel.invoke(poolsJoin, { pool: 'team' }).pipe(as(bob))
      const offer = yield* kernel.invoke(poolsOffer, { pool: 'team', offer: scriptedOffer }).pipe(as(bob))
      assert.strictEqual(offer.concurrency, 1, 'a model offer is a semaphore of one by default')

      const lease = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, ttlMs: 60_000 }).pipe(as(alice))
      assert.strictEqual(lease.offer, offer.id)
      assert.isString(lease.signature)
      const used = yield* kernel.invoke(poolsUse, { pool: 'team', lease: lease.id, use: ask('hello') }).pipe(as(alice))
      assert.deepStrictEqual(used.output._tag === 'Model' ? used.output.result.text : null, 'local answers 1')
      assert.deepInclude(used.receipt, { giver: 'bob', taker: 'alice', measuredBy: 'usage.record', measured: true, tokens: 15, units: 15, verified: true })
      assert.deepStrictEqual(used.lease.used, { units: 15, calls: 1 })

      // The receipt is signed with the installation's did:key: anyone can check it, an edited one fails.
      const keys = yield* KeyIdentities.pipe(
        Effect.provide(KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))),
      )
      const body = Schema.encodeSync(ReceiptBody)(used.receipt)
      assert.isTrue(yield* keys.verify({ did: used.receipt.signer, payload: body, signature: used.receipt.signature ?? '' }))
      assert.isFalse(yield* keys.verify({ did: used.receipt.signer, payload: { ...body, units: 1 }, signature: used.receipt.signature ?? '' }))

      const ledger = yield* kernel.invoke(poolsLedger, { pool: 'team' }).pipe(as(bob))
      assert.deepStrictEqual(
        ledger.rows.map(row => [row.member, row.given, row.taken, row.balance]),
        [
          ['alice', 0, 15, -15],
          ['bob', 15, 0, 15],
        ],
      )
      assert.lengthOf(yield* kernel.invoke(poolsReceipts, { pool: 'team' }).pipe(as(alice)), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a call made while a lease ran stays uncorrected: its count names no call and its receipts are signed', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      yield* kernel.invoke(poolsOffer, { pool: 'team', offer: scriptedOffer }).pipe(as(alice))
      yield* TestClock.adjust('1 hour')
      const lease = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, ttlMs: 60_000 }).pipe(as(alice))
      const amounts = { inputTokens: 1, outputTokens: 1, costMicros: 1 }
      const correct = (at: number) =>
        kernel.invoke(usageCorrectCopies, { id: 1, at, run: null, thread: 't1', participant: 'alice', model: 'opus', from: amounts, to: amounts })
      yield* correct(lease.expiresAt - 60_001)
      yield* correct(lease.expiresAt + 1)
      assert.include(failureOf(yield* Effect.exit(correct(lease.expiresAt - 1))), 'a pool lease ran at its time')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reciprocity refuses taking more than k × given + grace, and admits more once others used what a member offered', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'fair', reciprocity: { k: 1, grace: 20 } }).pipe(as(alice))
      yield* kernel.invoke(poolsJoin, { pool: 'fair' }).pipe(as(bob))
      const refused = yield* Effect.exit(kernel.invoke(poolsLease, { pool: 'fair', need: modelNeed, limits: { units: 50 } }).pipe(as(bob)))
      const reason = failureOf(refused)
      assert.include(reason, 'OperationDenied')
      assert.include(reason, 'reciprocity: bob gave 0 and took 0 units in pool fair')
      assert.include(reason, '(20 left, 50 wanted)')
      assert.include(reason, 'notre pools offer fair', 'the refusal says what to do')

      yield* kernel.invoke(poolsOffer, { pool: 'fair', offer: scriptedOffer }).pipe(as(bob))
      const aliceLease = yield* kernel.invoke(poolsLease, { pool: 'fair', need: modelNeed }).pipe(as(alice))
      assert.strictEqual(aliceLease.limits.units, 20, 'a lease is capped at what reciprocity admits')
      yield* kernel.invoke(poolsUse, { pool: 'fair', lease: aliceLease.id, use: ask('hi') }).pipe(as(alice))
      yield* kernel.invoke(poolsOffer, { pool: 'fair', offer: scriptedOffer }).pipe(as(alice))

      const bobLease = yield* kernel.invoke(poolsLease, { pool: 'fair', need: modelNeed, limits: { units: 35 } }).pipe(as(bob))
      assert.strictEqual(bobLease.limits.units, 35, 'bob gave 15, so 15 + 20 grace')
      const used = yield* kernel.invoke(poolsUse, { pool: 'fair', lease: bobLease.id, use: ask('hi') }).pipe(as(bob))
      assert.strictEqual(used.receipt.giver, 'alice')
      const ledger = yield* kernel.invoke(poolsLedger, { pool: 'fair' }).pipe(as(bob))
      assert.deepStrictEqual(
        ledger.rows.map(row => [row.member, row.given, row.taken, row.allowance]),
        [
          ['alice', 15, 15, 20],
          ['bob', 15, 15, 20],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('usage beyond a lease is refused: calls, units, expiry, and any call made under the lease slot', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      yield* kernel.invoke(poolsJoin, { pool: 'team' }).pipe(as(bob))
      yield* kernel.invoke(poolsOffer, { pool: 'team', offer: { ...scriptedOffer, concurrency: 3 } }).pipe(as(bob))

      const once = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, limits: { calls: 1 } }).pipe(as(alice))
      yield* kernel.invoke(poolsUse, { pool: 'team', lease: once.id, use: ask('one') }).pipe(as(alice))
      const second = failureOf(yield* Effect.exit(kernel.invoke(poolsUse, { pool: 'team', lease: once.id, use: ask('two') }).pipe(as(alice))))
      assert.include(second, '"reason":"exhausted"')

      const small = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, limits: { units: 5 } }).pipe(as(alice))
      const tooBig = failureOf(yield* Effect.exit(kernel.invoke(poolsUse, { pool: 'team', lease: small.id, use: ask('a long question') }).pipe(as(alice))))
      assert.include(tooBig, 'this call needs about')

      const short = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, ttlMs: 1_000 }).pipe(as(alice))
      yield* TestClock.adjust('1001 millis')
      const expired = failureOf(yield* Effect.exit(kernel.invoke(poolsUse, { pool: 'team', lease: short.id, use: ask('late') }).pipe(as(alice))))
      assert.include(expired, '"reason":"expired"')
      const states = (yield* kernel.invoke(poolsLeases, { pool: 'team' }).pipe(as(alice))).map(lease => [lease.id, lease.state])
      assert.deepInclude(states, [short.id, 'expired'])
      assert.deepInclude(states, [once.id, 'exhausted'])

      // R10: any bounded operation called under the slot of an ended lease is refused before it runs.
      const slot = { pool: 'team', lease: short.id, holder: 'alice', record: () => Effect.void }
      const direct = yield* Effect.exit(Stream.runDrain(kernel.stream(modelsInvoke, ask('direct').request)).pipe(effect => withLease(slot)(effect), as(alice)))
      assert.include(failureOf(direct), `lease ${short.id} is expired`)
      const unbounded = yield* Effect.exit(Stream.runDrain(kernel.stream(modelsInvoke, ask('free').request)).pipe(as(alice)))
      assert.isTrue(Exit.isSuccess(unbounded), 'a call outside any lease is not checked')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a lease the coordinator did not sign is refused by the owner', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      const offer = yield* kernel.invoke(poolsOffer, { pool: 'team', offer: scriptedOffer }).pipe(as(alice))
      const lease = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed, limits: { units: 20 } }).pipe(as(alice))
      const forged = { ...lease, limits: { units: 1_000_000 } }
      const refused = yield* Effect.exit(kernel.invoke(poolsExecute, { pool: 'team', offer: offer.id, lease: forged, use: ask('x') }))
      assert.include(failureOf(refused), 'is not signed by the coordinator')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('subscription capacity needs an explicit acceptTermsRisk, then carries the warning', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      const capacity = { _tag: 'Model' as const, provider: 'anthropic', model: 'anthropic/*', billing: 'subscription' as const }
      const refused = yield* Effect.exit(kernel.invoke(poolsOffer, { pool: 'team', offer: { capacity } }).pipe(as(alice)))
      assert.include(failureOf(refused), '"reason":"terms"')
      const offer = yield* kernel.invoke(poolsOffer, { pool: 'team', offer: { capacity, acceptTermsRisk: true } }).pipe(as(alice))
      assert.include(offer.warning ?? '', "may break the provider's terms")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a non-member is refused with how to join; policies rank cheapest, least-loaded and owner-first', () =>
    Effect.gen(function* () {
      const kernel = yield* localInstallation()
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      const outsider = yield* Effect.exit(kernel.invoke(poolsLease, { pool: 'team', need: modelNeed }).pipe(as(bob)))
      assert.include(failureOf(outsider), 'notre pools join')

      const offerOf = (id: string, owner: string, price: number, active: number) => ({
        offer: {
          id,
          pool: 'team',
          owner,
          installation: 'x',
          capacity: scriptedOffer.capacity,
          concurrency: 2,
          price,
          active,
          state: 'open' as const,
          warning: null,
          offeredAt: 0,
        },
        load: active / 2,
      })
      const candidates = [offerOf('a', 'alice', 2, 0), offerOf('b', 'bob', 1, 1), offerOf('c', 'carol', 3, 0)]
      const rank = (policy: string, given: Record<string, number> = {}) => kernel.invoke(poolsRank, { policy, holder: 'carol', candidates, given })
      assert.deepStrictEqual(yield* rank('cheapest'), ['b', 'a', 'c'])
      assert.deepStrictEqual(yield* rank('least-loaded'), ['a', 'c', 'b'])
      assert.deepStrictEqual(yield* rank('owner-first'), ['c', 'b', 'a'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect("a compute lease runs the command through the owner's fleet.run and charges its duration as slot time", () =>
    Effect.gen(function* () {
      const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 }).pipe(
        Effect.provide(Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto)),
      )
      const kernel = yield* localInstallation({ plugins: [toolsCorePlugin(), fleetPlugin({ coordinator })] })
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      yield* kernel.invoke(poolsJoin, { pool: 'team' }).pipe(as(bob))
      const offer = yield* kernel.invoke(poolsOffer, { pool: 'team', offer: { capacity: { _tag: 'Compute', labels: ['linux'], slots: 2 } } }).pipe(as(bob))
      const modelLease = failureOf(yield* Effect.exit(kernel.invoke(poolsLease, { pool: 'team', need: modelNeed }).pipe(as(alice))))
      assert.notInclude(modelLease, offer.id, 'a model need never picks compute capacity')

      const lease = yield* kernel.invoke(poolsLease, { pool: 'team', need: { _tag: 'Compute', labels: ['linux'] } }).pipe(as(alice))
      assert.strictEqual(lease.offer, offer.id)
      const used = yield* kernel.invoke(poolsUse, { pool: 'team', lease: lease.id, use: { _tag: 'Command', command: 'echo leased' } }).pipe(as(alice))
      assert.deepStrictEqual(used.output._tag === 'Command' ? [used.output.result.exitCode, used.output.result.stdout] : null, [0, 'leased\n'])
      assert.deepInclude(used.receipt, { giver: 'bob', taker: 'alice', measuredBy: 'fleet.run', tokens: 0, verified: true })
      assert.strictEqual(used.receipt.slotMillis, used.output._tag === 'Command' ? used.output.result.durationMs : -1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("an offer's quota limit refuses a call once the owner's recorded plan window passes it, before anything runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const profilesRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-pools-profiles-' })
      // No test may start a real subscription CLI: the binary does not exist, and the quota comes from a recorded reading.
      const cli = { claude: { binary: '/nonexistent/claude' } }
      const kernel = yield* localInstallation({ plugins: [aiAccountsPlugin({ profilesRoot, cli, probeOnSelect: false })] })
      yield* kernel.invoke(accountsAdd, { id: 'cc-bob', kind: 'claude' })
      yield* kernel.invoke(poolsCreate, { id: 'team' }).pipe(as(alice))
      yield* kernel.invoke(poolsJoin, { pool: 'team' }).pipe(as(bob))
      const capacity = { ...scriptedOffer.capacity, account: 'cc-bob', billing: 'subscription' as const, quota: [{ window: '*', maxPercent: 80 }] }
      yield* kernel.invoke(poolsOffer, { pool: 'team', offer: { capacity, acceptTermsRisk: true } }).pipe(as(bob))
      const lease = yield* kernel.invoke(poolsLease, { pool: 'team', need: modelNeed }).pipe(as(alice))

      yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-bob', windows: [{ id: 'five_hour', usedPercent: 50, resetsAt: null, status: 'allowed' }] })
      const under = yield* kernel.invoke(poolsUse, { pool: 'team', lease: lease.id, use: ask('first') }).pipe(as(alice))
      assert.strictEqual(under.lease.used.calls, 1)

      yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-bob', windows: [{ id: 'five_hour', usedPercent: 90, resetsAt: null, status: 'warning' }] })
      const refused = failureOf(yield* Effect.exit(kernel.invoke(poolsUse, { pool: 'team', lease: lease.id, use: ask('second') }).pipe(as(alice))))
      assert.include(refused, '"reason":"quota"')
      assert.include(refused, 'window is at 90% (the owner keeps it under 80%)')
      const after = (yield* kernel.invoke(poolsLeases, { pool: 'team' }).pipe(as(alice))).find(entry => entry.id === lease.id)
      assert.strictEqual(after?.used.calls, 1, 'the refused call did not run')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
