import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { pluginsConfigure } from '@notrecode/plugin-manager/contracts'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { type JsonObject, LiveConfig } from '@notrecode/runtime-contracts/services'
import { PersonSettings } from '@notrecode/runtime/person-settings'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Ref } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import {
  configHistory,
  configImport,
  configRevert,
  configSet,
  ConfigStores,
  configUndo,
  configWrite,
  makeConfigService,
  SettingsCatalog,
} from '../src/index.ts'
import { profilesCreate, profilesExport, profilesImport } from '../src/profile-contracts.ts'

const builtins = [...withConfigBuiltin(await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))), pluginManagerBuiltin]

const owner = { id: 'mine', kind: 'human' } as const
const agent: Participant = { id: 'agent:default', kind: 'agent', onBehalfOf: owner }
/** Everyone who calls for a person without being one. */
const callers: ReadonlyArray<Participant> = [
  agent,
  { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: owner },
  { id: 'timer', kind: 'automation', onBehalfOf: owner },
  { id: 'agent-loop', kind: 'service', onBehalfOf: agent },
  { id: 'bob', kind: 'human', onBehalfOf: owner },
]

const key = 'agent-loop.modelRoute'
const chosen = (model: string) => ({ model, account: 'work', effort: null, pickedBy: 'person' }) as const
const settings = (model: string) => ({ plugins: { builtin: { 'agent-loop': { config: { modelRoute: chosen(model) } } } } })
const { pickedBy: _mark, ...unmarkedChoice } = chosen('scripted/any')
const unmarked = (model: string) => ({ ...unmarkedChoice, model })
const profile = (config: JsonObject) => ({ format: 'notrecode.profile', version: 1, name: 'mine', config })
/** A profile that carries another installation's profile by value, and builds on it. */
const carrying = (model: string) => ({
  ...profile({}),
  name: 'carried',
  use: ['team/base'],
  imports: { 'team/base': { ...profile(settings(model)), name: 'base' } },
})

/** Nothing asks first here, so what is stored is what the write itself keeps. */
const unasked = { profile: { default: 'mine' }, approvals: { mode: 'full-access' }, plugins: { builtin: { mcp: { config: { callerWrites: 'guards' } } } } }

const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: 'kept-choice' })

/** One of several calls whose answers differ, made by the agent. */
const agentMakes = <E>(call: Effect.Effect<unknown, E>) => as(agent)(call)

/** Every operation that can put a whole new choice into a configuration document, each naming its own model. */
const writes = (kernel: KernelShape, project: string) => ({
  'config.set': (model: string) => kernel.invoke(configSet, { key, value: chosen(model), scope: 'installation' }),
  'config.set in the profile': (model: string) => kernel.invoke(configSet, { key, value: chosen(model), scope: 'profile' }),
  'config.set in the project': (model: string) => kernel.invoke(configSet, { key, value: chosen(model), scope: 'project', project }),
  'config.set on a thread': (model: string) => kernel.invoke(configSet, { key, value: chosen(model), scope: 'thread', thread: 'thread-1' }),
  'config.write': (model: string) =>
    kernel.invoke(configWrite, {
      document: { ...unasked, plugins: { builtin: { ...unasked.plugins.builtin, ...settings(model).plugins.builtin } } },
    }),
  'config.import': (model: string) =>
    kernel.invoke(configImport, {
      document: {
        format: 'notrecode.config',
        version: 1,
        exportedAt: '2026-12-26T00:00:00.000Z',
        selection: { plugins: null, keys: null },
        settings: [{ key, scope: 'installation', value: chosen(model) }],
        plugins: null,
        secrets: [],
      },
      apply: true,
      confirm: true,
    }),
  'profiles.import': (model: string) => kernel.invoke(profilesImport, { document: profile(settings(model)), place: 'home', apply: true, confirm: true }),
  'profiles.import of a profile that carries another': (model: string) =>
    kernel.invoke(profilesImport, { document: carrying(model), place: 'home', apply: true, confirm: true }),
  'profiles.create that carries another': (model: string) =>
    Effect.gen(function* () {
      yield* as(owner)(kernel.invoke(profilesImport, { document: { ...profile(settings(model)), name: 'base' }, place: 'home', apply: true, confirm: true }))
      const { share } = yield* as(owner)(kernel.invoke(profilesExport, { name: 'base' }))
      return yield* kernel.invoke(profilesCreate, { name: 'composed', place: 'home', imports: [`team=${share}`], use: ['team/base[plugins]'] })
    }),
  'plugins.configure': (model: string) => kernel.invoke(pluginsConfigure, { id: 'agent-loop', config: { modelRoute: chosen(model) } }),
})

/** Runs `body` on an installation with one project and one profile; `stored` is the text of every settings document. */
const installation = <A, E, R>(body: (options: { readonly project: string; readonly stored: Effect.Effect<string> }) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-choice-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-choice-project-' })
    yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(unasked))
    yield* fs.writeFileString(path.join(home, 'profiles', 'mine.json'), JSON.stringify(profile({})))
    const documents = [
      path.join(home, 'config.json'),
      path.join(home, 'profiles', 'mine.json'),
      path.join(home, 'profiles', 'composed.json'),
      path.join(home, 'profiles', 'carried.json'),
      path.join(home, 'data', 'config', 'threads', 'thread-1.json'),
      path.join(project, '.notrecode', 'config.json'),
    ]
    const stored = Effect.forEach(documents, file => Effect.orElseSucceed(fs.readFileString(file), () => '')).pipe(Effect.map(texts => texts.join('\n')))
    const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))

    return yield* body({ project, stored }).pipe(
      Effect.provide(local({ project, builtins: () => builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment))),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** Whether a stored route of `model` says a person picked it: a route is one flat object. */
const saysPicked = (text: string, model: string) => (text.match(/\{[^{}]*\}/gu) ?? []).some(route => route.includes(`"${model}"`) && route.includes('pickedBy'))

// Each case boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
const patience = 60_000

describe('a kept model choice records who made it', () => {
  it.live(
    'every way to write settings keeps the choice of a caller that is not a person, without saying a person made it',
    () =>
      installation(({ project, stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const claimed: Array<string> = []
          for (const [index, [name, write]] of Object.entries(writes(kernel, project)).entries()) {
            const model = `scripted/way-${index}`
            yield* agentMakes<unknown>(write(model))
            const text = yield* stored
            assert.include(text, model, `${name}: the choice is kept`)
            // The next way writes its own model over this one or beside it, so each way is read by the model it named.
            if (saysPicked(text, model)) claimed.push(name)
          }
          assert.deepStrictEqual(claimed, [], 'the ways that say a person picked it')
        }),
      ),
    patience,
  )

  it.live(
    'no caller that acts for a person counts as that person; the person does',
    () =>
      installation(({ stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const save = (model: string) => kernel.invoke(configSet, { key, value: chosen(model), scope: 'thread', thread: 'thread-1' })
          for (const [index, caller] of callers.entries()) {
            yield* as(caller)(save(`scripted/caller-${index}`))
            const text = yield* stored
            assert.include(text, `scripted/caller-${index}`, caller.id)
            assert.notInclude(text, 'pickedBy', caller.id)
          }
          yield* as(owner)(save('scripted/person'))
          assert.include(yield* stored, 'pickedBy')
          yield* as(agent)(save('scripted/person'))
          assert.include(yield* stored, 'pickedBy', 'writing the same choice again changes nothing')
          yield* as(agent)(save('scripted/other'))
          assert.notInclude(yield* stored, 'pickedBy', 'another choice is not the one the person made')
        }),
      ),
    patience,
  )

  it.live(
    'a choice an agent brings back with undo or revert is kept as the agent’s',
    () =>
      installation(({ stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const save = (model: string) => as(owner)(kernel.invoke(configSet, { key, value: chosen(model), scope: 'installation' }))
          const back = {
            undo: () => Effect.asVoid(kernel.invoke(configUndo, {})),
            revert: () => Effect.flatMap(kernel.invoke(configHistory, {}), ([change]) => Effect.asVoid(kernel.invoke(configRevert, { id: change?.id ?? '' }))),
          }
          const claimed: Array<string> = []
          for (const [name, bring] of Object.entries(back)) {
            yield* save(`scripted/${name}-first`)
            yield* save(`scripted/${name}-second`)
            yield* as(agent)(bring())
            const text = yield* stored
            assert.include(text, `scripted/${name}-first`, name)
            if (saysPicked(text, `scripted/${name}-first`)) claimed.push(name)
          }
          assert.deepStrictEqual(claimed, [], 'the ways that say a person picked it')
        }),
      ),
    patience,
  )

  it.live(
    'an agent’s write of another setting leaves the person’s choice as it is',
    () =>
      installation(({ stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* as(owner)(kernel.invoke(configSet, { key, value: chosen('scripted/person'), scope: 'installation' }))
          yield* as(agent)(kernel.invoke(configSet, { key: 'agent-loop.maxSteps', value: 7, scope: 'installation' }))
          const text = yield* stored
          assert.include(text, 'maxSteps')
          assert.include(text, 'pickedBy')
        }),
      ),
    patience,
  )

  it.live(
    'a copy of a thread’s settings is the person’s choice only when the person makes it',
    () =>
      installation(({ stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const config = yield* LiveConfig
          const copy = (from: string) => config.copySettings({ from, to: 'thread-1' })
          yield* as(owner)(kernel.invoke(configSet, { key, value: chosen('scripted/person'), scope: 'thread', thread: 'thread-0' }))

          yield* as(agent)(copy('thread-0'))
          const byAgent = yield* stored
          assert.include(byAgent, 'scripted/person', 'the copy runs on the same model')
          assert.isFalse(saysPicked(byAgent, 'scripted/person'), 'an agent’s copy')

          yield* as(owner)(copy('thread-0'))
          assert.isTrue(saysPicked(yield* stored, 'scripted/person'), 'the person’s copy')
          yield* as(agent)(copy('thread-1'))
          assert.isTrue(saysPicked(yield* stored, 'scripted/person'), 'a thread copied onto itself keeps what it had')
        }),
      ),
    patience,
  )

  it.live(
    'what a write answers and remembers is what was stored, so an agent’s change can be undone',
    () =>
      installation(({ project, stored }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const ways = writes(kernel, project)
          const answers = {
            'config.set': Effect.map(ways['config.set']('scripted/set'), ({ value }) => value),
            'config.write': Effect.map(ways['config.write']('scripted/write'), ({ changes }) => changes.find(change => change.key === key)?.to),
            'config.import': Effect.map(ways['config.import']('scripted/import'), ({ changes }) => changes.find(change => change.key === key)?.to),
          }
          for (const [name, answer] of Object.entries(answers)) {
            const model = `scripted/${name.slice('config.'.length)}`
            assert.deepStrictEqual(yield* agentMakes<unknown>(answer), unmarked(model), `${name}: the answer`)
            const [newest] = yield* kernel.invoke(configHistory, {})
            assert.deepStrictEqual(newest?.after, unmarked(model), `${name}: the history`)
          }

          yield* as(owner)(kernel.invoke(configSet, { key, value: chosen('scripted/person'), scope: 'installation' }))
          yield* as(agent)(kernel.invoke(configSet, { key, value: chosen('scripted/agent'), scope: 'installation' }))
          yield* as(owner)(kernel.invoke(configUndo, {}))
          assert.isTrue(saysPicked(yield* stored, 'scripted/person'), 'the person’s undo brings their own choice back')
        }),
      ),
    patience,
  )

  it.live('a refused write of an agent gives the person’s choice back as it was', () =>
    Effect.gen(function* () {
      const memory = yield* ConfigStores.memory()
      const store = PersonSettings.guarded({
        store: memory,
        catalog: builtins,
        running: Effect.succeed({ plugins: { builtin: {} } }),
        project: null,
        requested: undefined,
      })
      const before = settings('scripted/person')
      const refusing = yield* Ref.make(true)
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        // The configuration with the agent's choice is refused; the one put back is not.
        applyLive: options =>
          Effect.map(Ref.get(refusing), refuses =>
            refuses && options?.force !== true
              ? { applied: { generation: null, pendingRestart: [], failed: { message: 'refused here', hint: 'Use another one.' } }, refused: true }
              : { applied: { generation: null, pendingRestart: [], failed: null }, refused: false },
          ),
      })
      const attempts = {
        set: service.set({ key, value: chosen('scripted/agent'), scope: 'installation' }),
        write: service.write({ document: settings('scripted/agent') }),
      }
      for (const [name, attempt] of Object.entries(attempts)) {
        yield* memory.write({ scope: 'installation' }, before)
        const refused = yield* Effect.flip(agentMakes(attempt))
        assert.strictEqual(refused._tag, 'ConfigValueInvalid', name)
        assert.deepStrictEqual(Option.getOrThrow(yield* memory.read({ scope: 'installation' })), before, name)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
