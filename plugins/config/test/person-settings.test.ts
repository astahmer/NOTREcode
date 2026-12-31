import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { pluginsConfigure } from '@notrecode/plugin-manager/contracts'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { pluginsDisable } from '@notrecode/runtime/plugin-switch-contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { configHistory, configImport, configRevert, configSet, configUndo, configUnset, configWrite } from '../src/index.ts'
import { profilesImport, profilesRemove, profilesUpdate, profilesUse } from '../src/profile-contracts.ts'

const builtins = [...withConfigBuiltin(await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))), pluginManagerBuiltin]

const owner = { id: 'mine', kind: 'human' } as const
/** Everyone who calls for a person without being one. */
const callers: ReadonlyArray<Participant> = [
  { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: owner },
  // What the server makes of a `notre` command an agent runs.
  { id: 'agent:default', kind: 'agent', onBehalfOf: owner },
  { id: 'timer', kind: 'automation', onBehalfOf: owner },
  { id: 'service:worker', kind: 'service', onBehalfOf: owner },
  { id: 'bob', kind: 'human', onBehalfOf: owner },
]

const key = 'agent-presets.preset'
const presets = (preset: string) => ({ plugins: { builtin: { 'agent-presets': { config: { preset } } } } })
const profile = (preset: string) => ({ format: 'notrecode.profile', version: 1, name: 'mine', config: presets(preset) })

/** Nothing asks first here, so what refuses the write is the setting itself. */
const unasked = {
  profile: { default: 'mine' },
  approvals: { mode: 'full-access' },
  plugins: { builtin: { mcp: { config: { callerWrites: 'guards' } } } },
}

/** What `participant` is told when it tries `write`. */
const refusalTo = (participant: Participant, name: string, write: Effect.Effect<unknown, { readonly message: string }>) =>
  Effect.flip(write).pipe(withInvocation({ participant, scope: {}, correlationId: name }))

/** Every operation that writes a configuration document, each asked to change the default preset or what decides it. */
const writes = (kernel: KernelShape, change: string) => ({
  'config.set': kernel.invoke(configSet, { key, value: 'other' }),
  'config.set in the profile': kernel.invoke(configSet, { key, value: 'other', scope: 'profile' }),
  'config.set on a thread': kernel.invoke(configSet, { key, value: 'other', scope: 'thread', thread: 'thread-1' }),
  'config.unset': kernel.invoke(configUnset, { key, scope: 'installation' }),
  'config.undo': kernel.invoke(configUndo, {}),
  'config.revert': kernel.invoke(configRevert, { id: change }),
  'config.write': kernel.invoke(configWrite, { document: { profile: { default: 'mine' }, ...presets('other') } }),
  'config.import': kernel.invoke(configImport, {
    document: {
      format: 'notrecode.config',
      version: 1,
      exportedAt: '2026-12-26T00:00:00.000Z',
      selection: { plugins: null, keys: null },
      settings: [{ key, scope: 'installation', value: 'other' }],
      plugins: null,
      secrets: [],
    },
    apply: true,
    confirm: true,
  }),
  'profiles.use': kernel.invoke(profilesUse, { clear: true }),
  'profiles.update': kernel.invoke(profilesUpdate, { name: 'mine', disable: ['agent-presets'] }),
  'profiles.import': kernel.invoke(profilesImport, { document: profile('other'), place: 'home', apply: true, confirm: true }),
  'profiles.remove': kernel.invoke(profilesRemove, { name: 'mine', confirm: true }),
  'plugins.configure': kernel.invoke(pluginsConfigure, { id: 'agent-presets', config: { preset: 'other' } }),
  'plugins.disable': kernel.invoke(pluginsDisable, { id: 'agent-presets' }),
})

describe('a setting that decides what an agent may do', () => {
  it.live(
    'is written by a person alone: every other caller is refused on every way to write it, and no file changes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-person-settings-' })
        const files = [path.join(home, 'config.json'), path.join(home, 'profiles', 'mine.json')]
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(files[0] ?? '', JSON.stringify(unasked))
        yield* fs.writeFileString(files[1] ?? '', JSON.stringify(profile('careful')))
        const read = Effect.forEach(files, file => fs.readFileString(file))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const asOwner = withInvocation({ participant: owner, scope: {}, correlationId: 'owner' })
          yield* asOwner(kernel.invoke(configSet, { key, value: 'first', scope: 'installation' }))
          yield* asOwner(kernel.invoke(configSet, { key, value: 'second', scope: 'installation' }))
          const [change] = yield* kernel.invoke(configHistory, {})
          const before = yield* read
          for (const participant of callers)
            for (const [name, write] of Object.entries(writes(kernel, change?.id ?? ''))) {
              const told = yield* refusalTo(participant, name, write)
              // A profile is chosen and removed by a person alone, whatever it sets: that refusal comes before the store's.
              const [why, next] = 'reason' in told ? [String(told.reason), String(told.reason)] : [told.message, 'hint' in told ? String(told.hint) : '']
              const said = `${participant.kind}, ${name}: ${why}`
              assert.match(why, /cannot (change|call) /u, said)
              assert.match(next, /[Oo]nly a person (changes|may).*(Ask the person|Ask for it with agentPresets\.)/u, said)
              assert.deepStrictEqual(yield* read, before, said)
            }

          const step = yield* Effect.flip(kernel.invoke(configSet, { key, value: 'other' })).pipe(
            withInvocation({ participant: callers[1] ?? owner, scope: {}, correlationId: 'next-step' }),
          )
          assert.include('reason' in step ? step.reason : '', 'the person sees the change on a card', 'the refusal says how to ask')
          yield* asOwner(kernel.invoke(configUndo, {}))
          assert.include((yield* read)[0], 'first', 'the person still writes it')
        }).pipe(Effect.provide(local({ project: null, builtins: () => builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment))))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    60_000,
  )
})
