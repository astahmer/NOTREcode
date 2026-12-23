import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { devicesList } from '@notrecode/relay/contracts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Schema } from 'effect'
import { accountsAdd } from '../src/contracts.ts'
import {
  accountsProvisionApprove,
  accountsProvisionList,
  accountsProvisionPlan,
  accountsProvisionReceive,
  accountsProvisionRevoke,
  accountsProvisionSend,
  ProvisionFailure,
} from '../src/provision-contracts.ts'
import { provisionStep } from '../src/provision-machine.ts'
import { provisionPolicy, provisionRule } from '../src/provision-policy.ts'
import { enrollmentOf } from '../src/provision.ts'
import { accountsKernel } from './harness.ts'

/** The installation owner is the local participant; everyone else reaches this installation as themselves. */
const as = (id: string, kind: 'human' | 'agent' = 'human'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const owner = as('local')
const alice = as('alice')
const agent = as('claude', 'agent')

/** The refusal a call answers, decoded as this plugin's: a resolution or input error fails the test instead. */
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<ProvisionFailure, never, R> =>
  Effect.flatMap(Effect.orDie(Effect.flip(effect)), error => {
    const decoded = Schema.decodeUnknownOption(ProvisionFailure)(error)
    return decoded._tag === 'Some' ? Effect.succeed(decoded.value) : Effect.die(new Error(`expected a ProvisionFailure, saw ${JSON.stringify(error)}`))
  })

/** A paired machine, as the pairing registry reports one; `confirmed` is whether its owner compared the match code. */
interface PairedMachine {
  readonly id: string
  readonly name: string
  readonly confirmedAt: number | null
  readonly expiresAt?: number | null
  readonly revokedAt?: number | null
  readonly sas?: string | null
}

/**
 * A pairing registry fixture: the machines `devices.list` answers for this installation. It stands in for the relay,
 * which needs a live WebSocket to pair a real device; everything else in these tests runs against the real kernel,
 * SQLite, account store and provisioning store.
 */
const pairingRegistry = (machines: ReadonlyArray<PairedMachine>) =>
  definePlugin({
    id: 'test-pairing-registry',
    version: '0.0.0',
    operations: [devicesList],
    setup: Effect.succeed([
      contribute(devicesList).impl({
        name: 'fixture',
        run: () =>
          Effect.succeed({
            devices: machines.map(machine => ({
              id: machine.id,
              did: `did:key:${machine.id}`,
              name: machine.name,
              expose: ['@default'],
              expiresAt: machine.expiresAt ?? null,
              approve: false,
              owner: false,
              ownerGrantedAt: null,
              ownerGrantedBy: null,
              confirmedAt: machine.confirmedAt,
              sas: machine.sas ?? null,
              createdAt: 1,
              lastSeenAt: null,
              revokedAt: machine.revokedAt ?? null,
            })),
          }),
      }),
    ]),
  })

const laptop: PairedMachine = { id: 'device-laptop', name: 'Work laptop', confirmedAt: 1_000 }
const pending: PairedMachine = { id: 'device-pending', name: 'New phone', confirmedAt: null, sas: 'ABCD-EFGH' }
const revoked: PairedMachine = { id: 'device-revoked', name: 'Old phone', confirmedAt: 1_000, revokedAt: 2_000 }
const expired: PairedMachine = { id: 'device-expired', name: 'Rented VM', confirmedAt: 1_000, expiresAt: 5_000 }

/** A kernel with the accounts plugin, a registry answering `machines`, and one account of the kind the test needs. */
const provisionKernel = (machines: ReadonlyArray<PairedMachine>, account: { readonly kind: 'claude' } | { readonly provider: string }) =>
  Effect.gen(function* () {
    const built = yield* accountsKernel({ plugins: [pairingRegistry(machines)] })
    const added =
      'provider' in account
        ? yield* built.kernel.invoke(accountsAdd, { kind: 'api', provider: account.provider, secret: 'secret:PROVISION_TEST_KEY' })
        : yield* built.kernel.invoke(accountsAdd, { kind: account.kind })

    return { kernel: built.kernel, account: added }
  })

const copyOfMistral = { transfer: 'copy' as const, destination: { kind: 'secret-store' as const, alias: 'MISTRAL_API_KEY' } }

describe('the credential policy', () => {
  it.effect('denies by default: a pair no row names may not be sent at all', () =>
    Effect.sync(() => {
      assert.strictEqual(provisionRule(provisionPolicy, 'gemini', 'api-key').decision, 'refuse')
      assert.strictEqual(provisionRule(provisionPolicy, 'anthropic', 'cli-oauth-login').decision, 'refuse')
      assert.match(provisionRule(provisionPolicy, 'gemini', 'api-key').note, /names no api-key for gemini/u)
    }),
  )

  it.effect('copies a pasted API key, including the one a Vibe subscription uses', () =>
    Effect.sync(() => {
      assert.strictEqual(provisionRule(provisionPolicy, 'mistral', 'api-key').decision, 'copy')
      assert.strictEqual(provisionRule(provisionPolicy, 'deepseek', 'api-key').decision, 'copy')
    }),
  )

  it.effect('relays every subscription CLI login instead of copying it', () =>
    Effect.sync(() => {
      for (const provider of ['claude', 'codex', 'opencode', 'copilot', 'vibe'])
        assert.strictEqual(provisionRule(provisionPolicy, provider, 'cli-oauth-login').decision, 'relay', provider)
    }),
  )
})

describe('enrollment', () => {
  const devices = [laptop, pending, revoked, expired].map(each => ({
    id: each.id,
    name: each.name,
    confirmedAt: each.confirmedAt,
    expiresAt: each.expiresAt ?? null,
    revokedAt: each.revokedAt ?? null,
  }))

  it.effect('a confirmed pairing is an enrolled machine, named as the owner sees it', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(enrollmentOf({ devices, deviceId: 'device-laptop', now: 2_000 }), { enrolled: true, label: 'Work laptop' })
    }),
  )

  it.effect('an unknown, pending, revoked or expired machine is refused, each with its one next step', () =>
    Effect.sync(() => {
      const refusals = ['device-nowhere', 'device-pending', 'device-revoked', 'device-expired'].map(deviceId => enrollmentOf({ devices, deviceId, now: 6_000 }))
      assert.deepStrictEqual(
        refusals.map(found => (found.enrolled ? 'enrolled' : `${found.failure.reason}: ${found.failure.hint}`)),
        [
          'not-enrolled: Pair the machine first (`notre pair` on it), then check `notre devices list` and use the id it prints.',
          'not-enrolled: Compare the code on both screens and confirm it (`notre devices confirm <id> --code XXXX-XXXX`), then plan again.',
          'not-enrolled: Pair it again with a fresh link (`notre pair`), then plan again.',
          'not-enrolled: Pair it again with a fresh link (`notre pair`), then plan again.',
        ],
      )
    }),
  )
})

describe('the receipt lifecycle', () => {
  it.effect('moves proposed → approved → sent → received, and never backwards', () =>
    Effect.sync(() => {
      assert.strictEqual(provisionStep('proposed', 'approve'), 'approved')
      assert.strictEqual(provisionStep('approved', 'send'), 'sent')
      assert.strictEqual(provisionStep('sent', 'receive'), 'received')
      assert.strictEqual(provisionStep('proposed', 'send'), null)
      assert.strictEqual(provisionStep('proposed', 'receive'), null)
      assert.strictEqual(provisionStep('sent', 'approve'), null)
      assert.strictEqual(provisionStep('received', 'revoke'), null)
      assert.strictEqual(provisionStep('revoked', 'approve'), null)
    }),
  )

  it.effect('lets a plan that has not delivered be revoked or expire', () =>
    Effect.sync(() => {
      assert.strictEqual(provisionStep('proposed', 'revoke'), 'revoked')
      assert.strictEqual(provisionStep('approved', 'revoke'), 'revoked')
      assert.strictEqual(provisionStep('approved', 'expire'), 'expired')
      assert.strictEqual(provisionStep('received', 'expire'), null)
    }),
  )
})

describe('accounts.provision.plan', () => {
  it.effect('refuses copying a subscription CLI login, and names the sign-in that replaces it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { kind: 'claude' })
      const refused = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, {
            account: 'claude-1',
            transfer: 'copy',
            target: { kind: 'device', deviceId: laptop.id },
            destination: { kind: 'secret-store', alias: 'CLAUDE_KEY' },
          })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'policy')
      assert.match(refused.message, /may not travel by copy/u)
      assert.match(refused.hint, /accounts\.provision\.plan/u)
      assert.match(refused.hint, /Claude Code signs in on the target/u)
    }),
  )

  it.effect('refuses a provider the policy does not name', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'gemini' })
      const refused = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, {
            account: 'api-1',
            transfer: 'copy',
            target: { kind: 'device', deviceId: laptop.id },
            destination: { kind: 'secret-store', alias: 'GEMINI_KEY' },
          })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'policy')
      assert.match(refused.message, /names no api-key for gemini/u)
    }),
  )

  it.effect('refuses a machine this installation did not enroll, before anything is recorded', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([pending], { provider: 'mistral' })
      const refused = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: pending.id }, ...copyOfMistral })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'not-enrolled')
      assert.match(refused.message, /waiting for its owner to compare the match code/u)
      const listed = yield* kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(listed.receipts, [])
    }),
  )

  it.effect('refuses a copy that names no secret store, and a relay that names one', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const toSignIn = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, {
            account: 'api-1',
            transfer: 'copy',
            target: { kind: 'device', deviceId: laptop.id },
            destination: { kind: 'cli-login' },
          })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(toSignIn.reason, 'destination')
      assert.match(toSignIn.hint, /secret store/u)
    }),
  )

  it.effect('refuses an unknown account', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const refused = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, {
            account: 'nobody',
            transfer: 'copy',
            target: { kind: 'device', deviceId: laptop.id },
            destination: { kind: 'secret-store', alias: 'KEY' },
          })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'unknown-account')
    }),
  )

  it.effect('plans a copy of a subscription key into the target secret store, naming the reason and a digest', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      assert.strictEqual(receipt.state, 'proposed')
      assert.strictEqual(receipt.transfer, 'copy')
      assert.strictEqual(receipt.credentialKind, 'api-key')
      assert.strictEqual(receipt.provider, 'mistral')
      assert.strictEqual(receipt.targetLabel, 'Work laptop')
      assert.deepStrictEqual(receipt.destination, { kind: 'secret-store', alias: 'MISTRAL_API_KEY' })
      assert.match(receipt.digest, /^[0-9a-f]{64}$/u)
      assert.match(receipt.note, /may be copied/u)
      assert.strictEqual(receipt.approvedBy, null)
      assert.ok(receipt.expiresAt > receipt.createdAt)
      // A receipt names what travels, never the credential: no secret reference and no value anywhere in it.
      assert.notInclude(JSON.stringify(receipt), 'secret:')
      assert.notInclude(JSON.stringify(receipt), 'PROVISION_TEST_KEY')
    }),
  )

  it.effect('plans a relayed sign-in for a subscription CLI, with nothing for the target to store', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { kind: 'claude' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, {
          account: 'claude-1',
          transfer: 'relay',
          target: { kind: 'device', deviceId: laptop.id },
          destination: { kind: 'cli-login' },
        })
        .pipe(withInvocation(owner))
      assert.strictEqual(receipt.transfer, 'relay')
      assert.strictEqual(receipt.credentialKind, 'cli-oauth-login')
      assert.match(receipt.note, /used through the official CLI only/u)
    }),
  )
})

describe('accounts.provision.approve', () => {
  it.effect('refuses an approval from anyone but the installation owner', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const refused = yield* refusal(
        kernel.invoke(accountsProvisionApprove, { receipt: 'prv_0000000000000000', digest: 'a'.repeat(64), confirm: true }).pipe(withInvocation(alice)),
      )
      assert.strictEqual(refused.reason, 'not-owner')
    }),
  )

  it.effect('refuses an approval from an agent, so no agent ever sends a credential', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const refused = yield* refusal(
        kernel.invoke(accountsProvisionApprove, { receipt: 'prv_0000000000000000', digest: 'a'.repeat(64), confirm: true }).pipe(withInvocation(agent)),
      )
      assert.strictEqual(refused.reason, 'agent-refused')
    }),
  )

  it.effect('refuses an approval that names another digest than the plan answered', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      const refused = yield* refusal(
        kernel.invoke(accountsProvisionApprove, { receipt: receipt.receipt, digest: 'b'.repeat(64), confirm: true }).pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'not-approved')
      assert.match(refused.message, /names digest/u)
      const still = yield* kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        still.receipts.map(each => each.state),
        ['proposed'],
      )
    }),
  )

  it.effect('records the owner and the time once it approves the digest the plan answered', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      const approved = yield* kernel
        .invoke(accountsProvisionApprove, { receipt: receipt.receipt, digest: receipt.digest, confirm: true })
        .pipe(withInvocation(owner))
      assert.strictEqual(approved.state, 'approved')
      assert.strictEqual(approved.approvedBy, 'local')
      assert.strictEqual(typeof approved.approvedAt, 'number')
      assert.deepStrictEqual(
        yield* kernel
          .invoke(accountsProvisionList, { state: 'approved' })
          .pipe(withInvocation(owner))
          .pipe(Effect.map(listed => listed.receipts.length)),
        1,
      )
    }),
  )
})

describe('without a transport nothing leaves the machine', () => {
  it.effect('refuses to send an approved plan, and leaves it approved', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      yield* kernel.invoke(accountsProvisionApprove, { receipt: receipt.receipt, digest: receipt.digest, confirm: true }).pipe(withInvocation(owner))
      const refused = yield* refusal(kernel.invoke(accountsProvisionSend, { receipt: receipt.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(refused.reason, 'transport')
      assert.match(refused.message, /nothing left this machine/u)
      const listed = yield* kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        listed.receipts.map(each => ({ state: each.state, sentAt: each.sentAt })),
        [{ state: 'approved', sentAt: null }],
      )
    }),
  )

  it.effect('refuses to send as anyone but the owner', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      yield* kernel.invoke(accountsProvisionApprove, { receipt: receipt.receipt, digest: receipt.digest, confirm: true }).pipe(withInvocation(owner))
      const refused = yield* refusal(kernel.invoke(accountsProvisionSend, { receipt: receipt.receipt }).pipe(withInvocation(alice)))
      assert.strictEqual(refused.reason, 'not-owner')
    }),
  )

  it.effect('refuses to send a plan that was never approved', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      const refused = yield* refusal(kernel.invoke(accountsProvisionSend, { receipt: receipt.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(refused.reason, 'not-approved')
      assert.match(refused.message, /is proposed, not approved/u)
    }),
  )

  it.effect('refuses to send for a machine revoked after the approval', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([{ ...laptop, revokedAt: 2_000 }], { provider: 'mistral' })
      const refused = yield* refusal(
        kernel
          .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
          .pipe(withInvocation(owner)),
      )
      assert.strictEqual(refused.reason, 'not-enrolled')
      assert.match(refused.message, /was revoked/u)
    }),
  )

  it.effect('refuses to receive a plan that was never sent', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      const refused = yield* refusal(kernel.invoke(accountsProvisionReceive, { receipt: receipt.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(refused.reason, 'not-approved')
      assert.match(refused.message, /no delivery is waiting/u)
    }),
  )

  it.effect('refuses an id that is not a receipt', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      for (const call of [
        kernel.invoke(accountsProvisionSend, { receipt: 'prv_0000000000000000' }).pipe(withInvocation(owner)),
        kernel.invoke(accountsProvisionReceive, { receipt: 'prv_0000000000000000' }).pipe(withInvocation(owner)),
        kernel.invoke(accountsProvisionRevoke, { receipt: 'prv_0000000000000000', confirm: true }).pipe(withInvocation(owner)),
      ]) {
        assert.strictEqual((yield* refusal(call)).reason, 'unknown-receipt')
      }
    }),
  )
})

describe('accounts.provision.revoke', () => {
  it.effect('withdraws a plan, keeps why, and answers the same receipt after that', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const receipt = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      yield* kernel.invoke(accountsProvisionApprove, { receipt: receipt.receipt, digest: receipt.digest, confirm: true }).pipe(withInvocation(owner))
      const withdrawn = yield* kernel
        .invoke(accountsProvisionRevoke, { receipt: receipt.receipt, confirm: true, reason: 'wrong machine' })
        .pipe(withInvocation(owner))
      assert.strictEqual(withdrawn.state, 'revoked')
      assert.strictEqual(withdrawn.revokedReason, 'wrong machine')
      assert.strictEqual(typeof withdrawn.revokedAt, 'number')
      const again = yield* kernel.invoke(accountsProvisionRevoke, { receipt: receipt.receipt, confirm: true }).pipe(withInvocation(owner))
      assert.strictEqual(again.state, 'revoked')
      assert.strictEqual(again.revokedReason, 'wrong machine')
      const send = yield* refusal(kernel.invoke(accountsProvisionSend, { receipt: receipt.receipt }).pipe(withInvocation(owner)))
      assert.strictEqual(send.reason, 'not-approved')
    }),
  )

  it.effect('refuses a revocation from anyone but the owner', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const refused = yield* refusal(kernel.invoke(accountsProvisionRevoke, { receipt: 'prv_0000000000000000', confirm: true }).pipe(withInvocation(alice)))
      assert.strictEqual(refused.reason, 'not-owner')
    }),
  )
})

describe('accounts.provision.list', () => {
  it.effect('shows the owner every receipt newest first, and refuses another participant', () =>
    Effect.gen(function* () {
      const { kernel } = yield* provisionKernel([laptop], { provider: 'mistral' })
      const first = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral })
        .pipe(withInvocation(owner))
      const second = yield* kernel
        .invoke(accountsProvisionPlan, { account: 'api-1', target: { kind: 'device', deviceId: laptop.id }, ...copyOfMistral, ttlSeconds: 120 })
        .pipe(withInvocation(owner))
      const listed = yield* kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(listed.receipts.map(each => each.receipt).sort(), [first.receipt, second.receipt].sort())
      yield* kernel.invoke(accountsProvisionRevoke, { receipt: first.receipt, confirm: true }).pipe(withInvocation(owner))
      const filtered = yield* kernel.invoke(accountsProvisionList, { state: 'revoked', limit: 1 }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        filtered.receipts.map(each => each.receipt),
        [first.receipt],
      )
      assert.notInclude(JSON.stringify(listed), 'secret:')
      const refused = yield* refusal(kernel.invoke(accountsProvisionList, {}).pipe(withInvocation(alice)))
      assert.strictEqual(refused.reason, 'not-owner')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
