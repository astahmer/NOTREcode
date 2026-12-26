import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentsList } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ConfigProvider, Effect, FileSystem, Path } from 'effect'
import { agentExternalCli, agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { firstBootInSetup, scratch, session } from './harness.ts'

firstBootInSetup()

/**
 * A stand-in for `@notrecode/ai-accounts` behind the seam: the CLI it was told to run for copilot
 * (`ai-accounts.cli.copilot.binary`), and the version-targets list it registers.
 */
const configuredCli = (binary: string | null) =>
  definePlugin({
    id: 'test-configured-cli',
    version: '1',
    operations: [agentExternalCli, harnessVersionTargets],
    setup: Effect.succeed([
      contribute(agentExternalCli).impl({ name: 'copilot-cli', run: () => Effect.succeed(binary === null ? null : { binary, args: [] }) }),
      contribute(harnessVersionTargets).impl({ name: 'targets', run: () => Effect.succeed([]) }),
    ]),
  })

/**
 * A person who set `ai-accounts.cli.copilot.binary` to a Copilot outside `PATH` saw Copilot unavailable, and the picker
 * hid its models: the runtime looked only for a bare `copilot` on `PATH`. The runtime now asks the account plugin which
 * CLI it was configured with, for its availability and for the binary its turns spawn.
 */
describe('a CLI configured in the account plugin', () => {
  it.effect('makes the runtime available and is the binary its turns run', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-configured-cli-' })
      const emptyPath = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-empty-path-' })
      const copilot = path.join(bin, 'copilot-standalone')
      yield* fs.writeFileString(copilot, '#!/bin/sh\nexit 0\n')
      yield* fs.chmod(copilot, 0o755)
      const providers = [{ definition: { id: 'copilot', description: 'Copilot with no binary of its own.', protocol: 'copilot' }, protocols: [] }]
      // A `PATH` holding only an empty directory: a Copilot this host has installed decides nothing.
      const read = Effect.gen(function* () {
        const kernel = yield* Kernel
        const agents = yield* kernel.invoke(agentsList, {})
        const targets = yield* kernel.invoke(harnessVersionTargets, {})

        return { agent: agents.find(agent => agent.id === 'copilot'), target: targets.find(target => target.agent === 'copilot') }
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ PATH: emptyPath }))))

      const configured = yield* session({ ...dirs, mode: 'protocols', providers, plugins: [configuredCli(copilot)] }, read)
      assert.strictEqual(configured.agent?.available, true)
      assert.deepStrictEqual(configured.target, { agent: 'copilot', protocol: 'copilot', binary: copilot, args: [] })

      // Nothing configured: the bare `copilot`, which an empty `PATH` does not have.
      const unconfigured = yield* session({ ...dirs, mode: 'protocols', providers, plugins: [configuredCli(null)] }, read)
      assert.strictEqual(unconfigured.agent?.available, false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** A stand-in for `@notrecode/ai-accounts`: the models each CLI's catalog has on record, without starting one. */
const recordedModels = definePlugin({
  id: 'fixture-recorded-models',
  version: '1.0.0',
  operations: [agentExternalModels],
  setup: Effect.succeed([
    contribute(agentExternalModels).impl({
      name: 'recorded',
      run: ({ agent }) =>
        Effect.succeed({
          choices: agent === 'opencode' ? [{ id: 'fixture/sol-1', source: 'discovered' as const, accounts: [], available: true, efforts: [] }] : [],
          state: 'discovered' as const,
          detail: 'recorded by the fixture',
        }),
    }),
  ]),
})

/** The page asks this to name a thread's runtime; every agent with every catalog weighed 30 kB for that one id. */
describe('agents.list for one model', () => {
  it.effect('answers the CLI the id starts with, else the one whose catalog lists it, else nobody', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const providers = ['copilot', 'opencode'].map(id => ({
        definition: { id, description: `The ${id} fixture.`, protocol: 'copilot' as const },
        protocols: [],
      }))
      const listed = yield* session(
        { ...dirs, mode: 'protocols', providers, plugins: [recordedModels] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const running = (model: string) => Effect.map(kernel.invoke(agentsList, { model }), agents => agents.map(agent => agent.id))

          return {
            first: yield* running('copilot/gpt-6'),
            last: yield* running('opencode/fixture/sol-1'),
            listing: yield* running('fixture/sol-1'),
            nobody: yield* running('scripted/model'),
            plain: Object.keys((yield* kernel.invoke(agentsList, { model: 'fixture/sol-1' }))[0] ?? {}).includes('modelChoices'),
          }
        }),
      )
      assert.deepStrictEqual(listed, { first: ['copilot'], last: ['opencode'], listing: ['opencode'], nobody: [], plain: false })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
