import { describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import type { PluginControlShape } from '@notrecode/runtime-contracts/services'
import { ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { deviceCockpitBuiltin } from '../src/builtin.ts'
import { deviceCockpitSettingsRead } from '../src/contracts/operations/settings.ts'
import { deviceCockpitToolsPlan } from '../src/contracts/operations/tools.ts'
import { rmSync, mkdtempSync, join, tmpdir } from './support/node-sync.ts'
import { nodeFileSystem } from './support/node-platform.ts'
import { agentInvocation, personInvocation } from './support/test-invocations.ts'

const mcpSeam = definePlugin({
  id: 'device-cockpit-test-mcp',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the Device Cockpit built-in entry', () => {
  it.effect('is off by default, and boots through builtin.load without spawning, downloading, or exposing device tools', () =>
    Effect.gen(function* () {
      expect(deviceCockpitBuiltin.id).toBe('device-cockpit')
      expect(deviceCockpitBuiltin.enabledByDefault).toBe(false)
      expect(deviceCockpitBuiltin.manifest.name).toBe('Device Cockpit')
      expect(deviceCockpitBuiltin.description.length).toBeLessThanOrEqual(160)
      expect(deviceCockpitBuiltin.manifest.requires).toEqual({ plugins: ['threads'] })
      expect(deviceCockpitBuiltin.manifest.capabilities).toEqual({
        operations: ['deviceCockpit.*', 'device.*'],
        permissions: ['fs', 'net', 'process'],
      })

      const home = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'device-cockpit-builtin-'))),
        dir =>
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true })
          }),
      )
      const spawns: Array<string> = []
      const spySpawner = ChildProcessSpawner.make(command =>
        Effect.sync(() => {
          spawns.push(command._tag === 'StandardCommand' ? command.command : 'piped')
        }).pipe(Effect.andThen(Effect.die(new Error('Device Cockpit spawned a process before the person agreed')))),
      )
      // General installation and project config cannot supply the person’s device consent.
      const config = yield* Schema.decodeUnknownEffect(deviceCockpitBuiltin.config)({
        useDevices: true,
        agentAccess: true,
        projectAgentAccess: { '/work/a': true },
      })
      const plugins = yield* Effect.promise(() => deviceCockpitBuiltin.load(config))
      const pluginControl = {
        home,
        project: null,
        // SAFETY: Device Cockpit setup reads only `home`; the runtime host supplies every other PluginControl field.
      } as PluginControlShape
      const services = Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, nodeFileSystem),
        Path.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spySpawner),
        Layer.succeed(PluginControl, pluginControl),
      )

      const originalFetch = globalThis.fetch
      let fetchCalls = 0
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const spyFetch: typeof globalThis.fetch = (input, init) => {
            fetchCalls += 1
            return originalFetch(input, init)
          }
          globalThis.fetch = spyFetch
        }),
        () =>
          Effect.gen(function* () {
            const kernel = yield* makeKernel([mcpSeam, ...plugins]).pipe(Effect.provide(services))
            const settings = yield* kernel.invoke(deviceCockpitSettingsRead, {}).pipe(withInvocation(personInvocation))
            expect(settings).toMatchObject({ useDevices: false, agentAccess: false, projectAgentAccess: {}, onboardingCompleted: false })
            const plan = yield* kernel.invoke(deviceCockpitToolsPlan, {}).pipe(withInvocation(personInvocation))
            expect(plan.tools.every(tool => !tool.installed)).toBe(true)

            const exposed = yield* kernel.invoke(toolsExposed, {}).pipe(withInvocation(agentInvocation('thread-1')))
            const deviceTools = exposed.filter(entry => entry._tag === 'Tool' && entry.operation.startsWith('device.'))
            expect(deviceTools).toEqual([])

            expect(spawns).toEqual([])
            expect(fetchCalls).toBe(0)
            const dataDir = join(home, 'plugins', 'device-cockpit', 'data')
            const toolsDir = join(dataDir, 'tools')
            const downloaded = (yield* nodeFileSystem.exists(toolsDir).pipe(Effect.orElseSucceed(() => false)))
              ? yield* nodeFileSystem.readDirectory(toolsDir).pipe(Effect.orElseSucceed(() => []))
              : []
            expect(downloaded).toEqual([])
          }),
        () =>
          Effect.sync(() => {
            globalThis.fetch = originalFetch
          }),
      )
    }).pipe(Effect.scoped),
  )
})
