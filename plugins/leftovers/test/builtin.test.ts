import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local, type ProfileOptions, type Runtime } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { leftoversList } from '../src/contracts.ts'

/** A fresh installation home and project directory; `NOTRECODE_HOME` is the only environment the runtime sees. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-leftovers-builtin-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })

  return { home: path.join(root, 'home'), project }
})

const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(
    Effect.provide(
      local(options.profile).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))),
      ),
    ),
  )

/**
 * The leftovers built-in in a booted runtime: the Settings section the plugin contributes as an Effect UI island (drawn in
 * `plugins/leftovers/test/settings.effect.test.ts`) and the preview `leftovers.list` it reads, over the default kinds. Its
 * exposure is the plugin's own (`plugins/leftovers/test/leftovers.test.ts`).
 */
describe('the leftovers built-in', () => {
  it.live(
    'serves its Settings section and answers the preview the section reads',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel

            // Its Settings section is the plugin's own Effect UI island (`./ui/settings`), contributed by the plugin
            // itself: the built-in serves no `ui/` folder for it any more.
            const sections = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry._tag === 'SettingsSection')
            assert.deepInclude(sections, {
              _tag: 'SettingsSection',
              plugin: 'leftovers',
              id: 'leftovers.settings',
              title: 'Leftovers',
              group: 'plugins',
              category: 'data',
              keywords: 'cleanup worktrees processes grace period auto-scan',
              description: 'Grace period, the kinds to list, and auto-scan.',
              icon: 'trash',
              source: { _tag: 'Island', module: '@notrecode/leftovers/ui/settings' },
            })

            // The ownership ledger and the runs and artifacts built-ins are on by default: their kinds answer `ok` (the
            // ledger has no record of this run), the others `unavailable`.
            const report = yield* kernel.invoke(leftoversList, {})
            assert.deepStrictEqual(
              report.kinds.map(kind => kind.kind),
              ['process', 'workspace', 'unlanded-thread', 'thread-output', 'jj-workspace', 'git-lock', 'run', 'artifact', 'owned'],
            )
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // It boots the runtime (its plugins, storage and migrations) rather than calling the plugin alone.
    15_000,
  )
})
