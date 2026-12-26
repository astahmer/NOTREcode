import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { startersList } from '@notrecode/starters/contracts'
import { Effect, Layer, Option } from 'effect'
import { local, type ProfileOptions, type Runtime } from '@notrecode/runtime'
import { environment, platform, scratch } from './harness.ts'

const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/** How the read is classified: a tool agents, MCP and the command line get, or internal with its reason. */
const classified = Effect.gen(function* () {
  const exposed = yield* (yield* Kernel).invoke(toolsExposed, {})

  return exposed.find(candidate => candidate._tag !== 'Resource' && candidate.operation === 'starters.list')
})

/** Whether the terminal is told to draw the rows. */
const inTerminal = Effect.gen(function* () {
  const entries = yield* (yield* Kernel).invoke(uiContributions, {})

  return entries.some(entry => entry._tag === 'DraftSuggestion' && entry.plugin === 'starters')
})

/**
 * The starters built-in: three tasks for an empty thread, derived from the project the installation runs for. The plugin
 * package owns the derivation and its entry, which also exposes the read to MCP when that built-in is
 * active.
 */
describe('the starters built-in', () => {
  it.live(
    'is on by default for the owner’s page alone: the read answers, no tool offers it, and a person can turn it off',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(startersList, {})).tasks.length, 3)
            assert.deepStrictEqual((yield* kernel.operation('starters.list')).exposure, ['ui'])
            // Classified, or the conformance suite calls it forgotten; as a tool, agents would get it.
            assert.strictEqual((yield* classified)?._tag, 'Internal', 'no agent, MCP client or command line gets a new tool')
            assert.isFalse(yield* inTerminal, 'the terminal draws none')
          }),
        })
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { starters: { enabled: false } } } })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.isTrue(Option.isNone(yield* Effect.option(kernel.operation('starters.list'))), 'off, nothing of it is left')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Two boots of the runtime on one home.
    20_000,
  )

  it.live(
    'answers three tasks for the project, and exposes the read on every channel, once set to show everywhere',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { starters: { config: { screens: 'everywhere' } } } } })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const answer = yield* kernel.invoke(startersList, {})
            // The profile's project is the directory the read derives from; three rows whatever it holds.
            assert.strictEqual(answer.project, dirs.project)
            assert.strictEqual(answer.tasks.length, 3)
            assert.strictEqual(new Set(answer.tasks.map(task => task.id)).size, 3)

            const entry = yield* classified
            assert.deepInclude(entry, { _tag: 'Tool', title: 'Starter tasks', readOnly: true, cli: { path: ['starters'] } })
            assert.include(JSON.stringify(entry), '\u0022each\u0022:\u0022tasks\u0022', 'the CLI and palette show one block per task')
            assert.isTrue(yield* inTerminal, 'the terminal draws the same rows')
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // It boots the runtime (its plugins, storage and migrations) rather than calling the plugin alone.
    15_000,
  )

  it.live(
    'answers no task on an installation without a project, so the empty page draws nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { starters: { enabled: true } } } })
        yield* session({
          home: dirs.home,
          profile: { project: null, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.deepStrictEqual(yield* kernel.invoke(startersList, {}), { project: null, tasks: [], unreadable: 0 })
          }),
        })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    15_000,
  )
})
