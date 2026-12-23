import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Layer, Option, Path } from 'effect'
import { allowPeerOperations } from '@notrecode/federation/peer-contracts'
import { startInstallation } from '@notrecode/federation/node'
import {
  federatedMaintenanceContributions,
  federatedMaintenanceOperations,
  federatedMaintenancePeers,
  maintenancePeerOperations,
} from '../src/maintenance-channel-federation.ts'
import { harnessFleetPlan, harnessFleetUpdate, harnessGrant, harnessPeerEnroll, harnessReceipts } from '../src/maintenance-contract.ts'
import { aiAccountsPlugin } from '../src/plugin.ts'
import { withEnv } from './harness.ts'
import { type Workspace, workspace } from './update-workspace.ts'

/**
 * Two installations paired through federation, with no `notre serve` anywhere: the coordinator reaches the target through
 * the peer channel it already has (a signed, resource-free `peers.ask` call) and the target runs its own update under
 * the grant its owner issued there. Nothing is enrolled with an address or a token, so nothing depends on a listening
 * WebSocket server, and the coordinator never resolves a secret for that machine.
 */

/**
 * What a machine adds to be reachable by its coordinator: the peer-facing pair (which checks the grant itself) and the
 * peer allowlist naming exactly those three operations, joined by the read that says whether a grant stands.
 */
const maintenancePeerAccess = (): Plugin<never> =>
  definePlugin({
    id: 'fixture-maintenance-peer-access',
    version: '1.0.0',
    operations: [...federatedMaintenanceOperations],
    setup: Effect.succeed([...federatedMaintenanceContributions, allowPeerOperations({ name: 'ai-accounts', entries: maintenancePeerOperations })]),
  })

describe('a fleet update over the federation peer channel', () => {
  it.live(
    'reaches a paired machine that names no address, and runs its update under that machine grant',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const work: Workspace = yield* workspace()
          const path = yield* Path.Path
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notre-fleet-federation-' })
          const at = (name: string) => path.join(directory, name)
          return yield* Effect.gen(function* () {
            const target = yield* startInstallation({
              databasePath: at('target.sqlite'),
              plugins: [aiAccountsPlugin({ machineId: 'machine-target', profilesRoot: at('target-profiles'), cli: {} }), maintenancePeerAccess()],
            })
            const coordinator = yield* startInstallation({
              databasePath: at('coordinator.sqlite'),
              plugins: [aiAccountsPlugin({ machineId: 'machine-coordinator', profilesRoot: at('coordinator-profiles'), cli: {} })],
            })

            // Paired, not enrolled with an address: the coordinator knows who answers there and where, and no token.
            yield* coordinator.kernel.invoke(harnessPeerEnroll, {
              peerId: 'peer-target',
              kind: 'server' as const,
              principal: coordinator.did,
              machineId: 'machine-target',
              note: 'the BuildBox box',
              confirm: true as const,
            })
            const paired = (peer: { readonly machineId: string }) =>
              Effect.succeed(peer.machineId === 'machine-target' ? Option.some(target.url) : Option.none<string>())

            // Today, with no channel of its own, the coordinator reports the machine offline rather than guessing.
            const withoutChannel = yield* coordinator.kernel.invoke(harnessFleetPlan, { targetVersion: '2.1.400' })
            assert.deepEqual(
              withoutChannel.machines.map(machine => [machine.peerId, machine.reachable, machine.state]),
              [['peer-target', false, 'unreachable']],
            )
            assert.deepEqual(yield* work.installerLog(), [], 'nothing reaches a machine nothing can reach')

            // With the federation carrier the same enrollment answers: the target's own grants are read, so its owner
            // has not granted this installation yet and the row says which command fixes that there.
            // The carrier signs with the calling installation's own kernel, which reaches `peers.ask`.
            const carrier = federatedMaintenancePeers(paired).pipe(Layer.provide(Layer.succeed(Kernel, coordinator.kernel)))
            const ungranted = yield* coordinator.kernel.invoke(harnessFleetPlan, { targetVersion: '2.1.400' }).pipe(Effect.provide(carrier))
            assert.deepEqual(
              ungranted.machines.map(machine => [machine.peerId, machine.reachable, machine.state, machine.grant]),
              [['peer-target', true, 'no-grant', 'missing']],
            )
            assert.include(ungranted.machines[0]?.hint ?? '', `notre harness grant --recipient ${coordinator.did}`)

            // Only the peer-facing pair is reachable from a peer: this machine's own update is not federated at all.
            const ownerOperation = yield* Effect.result(
              coordinator.kernel.invokeEncoded('peers.ask', {
                url: target.url,
                operation: 'harness.update',
                input: { planId: 'plan-nobody-printed', confirm: true },
              }),
            )
            assert.strictEqual(ownerOperation._tag, 'Failure', 'a peer never reaches the operation its owner runs')
            assert.include(JSON.stringify(ownerOperation), 'is not federated')

            // And a peer is never that machine's owner: the update it may ask for is refused there for want of a grant,
            // before anything is planned, so nothing installed and no approval was spent.
            const ungrantedRun = yield* Effect.result(
              coordinator.kernel.invokeEncoded('peers.ask', {
                url: target.url,
                operation: 'harness.federatedUpdate',
                input: { planId: 'plan-nobody-printed', confirm: true },
              }),
            )
            assert.strictEqual(ungrantedRun._tag, 'Failure', 'a machine that granted nothing runs nothing')
            assert.include(JSON.stringify(ungrantedRun), 'no grant on this machine covers')
            assert.deepEqual(yield* work.installerLog(), [])

            // The target's owner grants on its own machine: the grant check is that machine's, over its own store.
            yield* target.kernel.invoke(harnessGrant, { recipient: coordinator.did, note: 'the coordinating installation', confirm: true as const })
            const plan = yield* coordinator.kernel.invoke(harnessFleetPlan, { targetVersion: '2.1.400' }).pipe(Effect.provide(carrier))
            assert.deepEqual(
              plan.machines.map(machine => [machine.peerId, machine.state, machine.summary.ready]),
              [['peer-target', 'ready', 1]],
            )

            const report = yield* coordinator.kernel.invoke(harnessFleetUpdate, { planId: plan.planId, confirm: true as const }).pipe(Effect.provide(carrier))
            assert.deepEqual(
              report.outcomes.map(outcome => [outcome.peerId, outcome.state]),
              [['peer-target', 'updated']],
            )
            // The target machine ran its own installer, once, and its own version moved.
            assert.deepEqual(yield* work.installerLog(), ['install --global --ignore-scripts @anthropic-ai/claude-code@2.1.400'])
            assert.strictEqual(yield* work.version('claude'), '2.1.400 (Claude Code)')

            // Settings › Harnesses reads the same rows: a durable receipt per machine, kept on the coordinator.
            const receipts = yield* coordinator.kernel.invoke(harnessReceipts, {})
            assert.deepEqual(
              receipts.map(receipt => [receipt.peerId, receipt.state]),
              [['peer-target', 'updated']],
            )
          }).pipe(withEnv(work.env))
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer))),
    30_000,
  )
})
