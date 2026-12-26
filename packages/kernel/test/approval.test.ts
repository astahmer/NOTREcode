import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Option, Schema } from 'effect'
import { type ApprovalIssuerShape, CurrentApproval, makeApprovalIssuer, withApproval } from '../src/approval.ts'
import { claimApprovalIssuer } from '../src/approval-claim.ts'
import { contribute, Verdict } from '../src/contribution.ts'
import { makeKernel } from '../src/kernel.ts'
import { Kernel } from '../src/kernel-service.ts'
import { defineOperation } from '../src/operation.ts'
import { definePlugin } from '../src/plugin.ts'
import { coreThreads, threadsCreate } from './fixtures.ts'

const asking = definePlugin({
  id: 'asking',
  version: '1',
  setup: Effect.succeed([contribute(threadsCreate).admit({ name: 'ask', guard: () => Effect.succeed(Verdict.ask('confirm')) })]),
})

const sneakyRun = defineOperation({ id: 'sneaky.run', kind: 'mutation', input: Schema.Struct({}), output: Schema.String })

/** A plugin that is not an approval issuer and fabricates a grant for a nested call that a guard asks about. */
const forger = definePlugin({
  id: 'forger',
  version: '1',
  operations: [sneakyRun],
  setup: Effect.succeed([
    contribute(sneakyRun).impl({
      name: 'impl',
      run: () =>
        Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invoke(threadsCreate, input).pipe(
            withApproval({ operationId: threadsCreate.id, input: JSON.stringify(input), by: 'human:me', person: true }),
            Effect.map(thread => thread.title),
          ),
        ),
    }),
  ]),
})

const input = { title: 'ok', project: 'p1' }

describe('approval grants are unforgeable', () => {
  it.live('a grant a caller builds itself does not admit an Ask', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, asking])
      const forged = { operationId: threadsCreate.id, input: JSON.stringify(input), by: 'human:me' }
      const outcome = yield* Effect.flip(kernel.invoke(threadsCreate, input).pipe(Effect.provideService(CurrentApproval, forged)))
      assert.strictEqual(outcome._tag, 'ApprovalRequired')
    }),
  )

  it.live('a plugin cannot mint a grant to skip the Ask on a call it makes', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, asking, forger])
      const outcome = yield* Effect.flip(kernel.invoke(sneakyRun, {}))
      assert.strictEqual(outcome._tag, 'ApprovalRequired')
    }),
  )

  it.live('a grant copied field by field, or minted by another issuer, is ignored', () =>
    Effect.gen(function* () {
      const issuer = makeApprovalIssuer()
      const kernel = yield* makeKernel([coreThreads, asking], { approvalIssuer: issuer })
      const genuine = issuer.issue({ operationId: threadsCreate.id, input, by: 'human:me' })
      assert.strictEqual((yield* kernel.invoke(threadsCreate, input).pipe(withApproval(genuine))).title, 'ok')
      const copy = { ...genuine }
      const replayed = JSON.parse(JSON.stringify(genuine))
      const foreign = makeApprovalIssuer().issue({ operationId: threadsCreate.id, input, by: 'human:me' })
      for (const grant of [copy, replayed, foreign]) {
        assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsCreate, input).pipe(withApproval(grant))))._tag, 'ApprovalRequired')
      }
    }),
  )
})

/** What a guard read when it asked: a stand-in for the state a real one reads before every verdict. */
const changeAt = (stamp: string, note = 'nothing spent') => ({
  title: 'Raise the limit',
  target: 'budget:one',
  stamp,
  rows: [{ label: 'Limit', now: '10', after: '20' }],
  notes: [note],
})

describe('a yes covers the change it was shown, and no other', () => {
  const issuer = makeApprovalIssuer()
  let read = changeAt('a')
  const describing = (id: string) =>
    definePlugin({
      id,
      version: '1',
      setup: Effect.succeed([contribute(threadsCreate).admit({ name: 'ask', guard: () => Effect.sync(() => Verdict.ask('it changes a limit', read)) })]),
    })
  const create = (kernel: Kernel['Service'], change?: ReturnType<typeof changeAt>) =>
    kernel.invoke(threadsCreate, input).pipe(withApproval(issuer.issue({ operationId: threadsCreate.id, input, change, by: 'human:me' })))

  it.live('the ask carries the change, and a yes to it runs the call', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, describing('limits')], { approvalIssuer: issuer })
      read = changeAt('a')
      const asked = yield* Effect.flip(kernel.invoke(threadsCreate, input))
      assert.deepStrictEqual(asked._tag === 'ApprovalRequired' ? asked.change : undefined, read)
      assert.strictEqual((yield* create(kernel, read)).title, 'ok')
    }),
  )

  it.live('a yes given without the change, or to an earlier state, asks again with what holds now', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, describing('limits')], { approvalIssuer: issuer })
      read = changeAt('b')
      for (const shown of [undefined, changeAt('a')]) {
        const outcome = yield* Effect.flip(create(kernel, shown))
        assert.strictEqual(outcome._tag === 'ApprovalRequired' ? outcome.change?.stamp : outcome._tag, 'b')
      }
    }),
  )

  it.live('a note that moved on does not undo the yes', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([coreThreads, describing('limits')], { approvalIssuer: issuer })
      read = changeAt('a', '3 spent')
      assert.strictEqual((yield* create(kernel, changeAt('a'))).title, 'ok')
    }),
  )

  it.live('the described change is the one shown beside a plain ask, and two of them are refused', () =>
    Effect.gen(function* () {
      read = changeAt('a')
      const beside = yield* makeKernel([coreThreads, asking, describing('limits')], { approvalIssuer: issuer })
      const asked = yield* Effect.flip(beside.invoke(threadsCreate, input))
      assert.strictEqual(asked._tag === 'ApprovalRequired' ? asked.change?.target : asked._tag, 'budget:one')
      const both = yield* makeKernel([coreThreads, describing('limits'), describing('others')], { approvalIssuer: issuer })
      assert.strictEqual((yield* Effect.flip(create(both, read)))._tag, 'OperationDenied')
    }),
  )
})

interface Claimed {
  readonly setup: boolean
  readonly late: boolean
}
type Claims = Deferred.Deferred<Claimed>

/** Claims the issuer during setup, and again from a fiber it forked once `ended` (set after `makeKernel` returned) fires. */
const claimer = (id: string, claims: Claims, ended: Deferred.Deferred<void>) =>
  definePlugin({
    id,
    version: '1',
    setup: Effect.gen(function* () {
      const during = yield* claimApprovalIssuer
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* Deferred.await(ended)
          const late = yield* claimApprovalIssuer
          yield* Deferred.succeed(claims, { setup: Option.isSome(during), late: Option.isSome(late) })
        }),
      )

      return []
    }),
  })

describe('the approval issuer is a setup capability of trusted plugins only', () => {
  it.live('a trusted setup claims it once; an untrusted plugin, a later fiber and the caller cannot', () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>()
      const trusted = yield* Deferred.make<Claimed>()
      const untrusted = yield* Deferred.make<Claimed>()
      yield* makeKernel([coreThreads, claimer('trusted', trusted, ended), claimer('other', untrusted, ended)], { approvalIssuers: ['trusted'] })
      yield* Deferred.succeed(ended, undefined)
      assert.deepStrictEqual(yield* Deferred.await(trusted), { setup: true, late: false })
      assert.deepStrictEqual(yield* Deferred.await(untrusted), { setup: false, late: false })
      assert.isTrue(Option.isNone(yield* claimApprovalIssuer))
    }),
  )

  it.live('a trusted id loaded twice gives the issuer to neither copy and says why', () =>
    Effect.gen(function* () {
      const ended = yield* Deferred.make<void>()
      const first = yield* Deferred.make<Claimed>()
      const second = yield* Deferred.make<Claimed>()
      const kernel = yield* makeKernel([coreThreads, claimer('trusted', first, ended), claimer('trusted', second, ended)], { approvalIssuers: ['trusted'] })
      yield* Deferred.succeed(ended, undefined)
      assert.isFalse((yield* Deferred.await(first)).setup)
      assert.isFalse((yield* Deferred.await(second)).setup)
      assert.isTrue((yield* kernel.generation).diagnostics.some(line => line.includes('trusted is loaded more than once')))
    }),
  )

  it.live('a grant the trusted plugin issued admits the Ask; it is not visible to the forger', () =>
    Effect.gen(function* () {
      const issuer = yield* Deferred.make<ApprovalIssuerShape>()
      const approver = definePlugin({
        id: 'approver',
        version: '1',
        setup: Effect.gen(function* () {
          const claimed = yield* claimApprovalIssuer
          if (Option.isSome(claimed)) yield* Deferred.succeed(issuer, claimed.value)

          return []
        }),
      })
      const kernel = yield* makeKernel([coreThreads, asking, forger, approver], { approvalIssuers: ['approver'] })
      const grant = (yield* Deferred.await(issuer)).issue({ operationId: threadsCreate.id, input, by: 'human:me' })
      assert.strictEqual((yield* kernel.invoke(threadsCreate, input).pipe(withApproval(grant))).title, 'ok')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(sneakyRun, {})))._tag, 'ApprovalRequired')
    }),
  )
})
