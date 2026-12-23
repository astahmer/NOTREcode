import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { click, fill, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

/** A plugin that asks for a secret and its data directory; it imports by the file URLs this package resolves (the dev home is outside the workspace). */
const writeVault = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(directory, 'src'), { recursive: true })
    yield* fs.writeFileString(
      path.join(directory, 'notrecode.plugin.json'),
      JSON.stringify({
        id: 'vault',
        name: 'Vault',
        description: 'Reads one secret.',
        version: '1.0.0',
        entry: 'src/vault.ts',
        capabilities: { operations: ['vault.ping'], permissions: ['secrets', 'fs'], access: { secrets: ['TOKEN'], fs: { write: ['$data'] } } },
      }),
    )
    yield* fs.writeFileString(
      path.join(directory, 'src', 'vault.ts'),
      `import { Effect, Schema } from '${import.meta.resolve('effect')}'
import { contribute } from '${import.meta.resolve('@notrecode/kernel/contribution')}'
import { defineOperation } from '${import.meta.resolve('@notrecode/kernel/operation')}'
import { definePlugin } from '${import.meta.resolve('@notrecode/kernel/plugin')}'
const ping = defineOperation({ id: 'vault.ping', kind: 'query', description: 'Answers pong.', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({ id: 'vault', version: '1.0.0', operations: [ping], setup: Effect.succeed([contribute(ping).impl({ name: 'pong', run: () => Effect.succeed('pong') })]) })
`,
    )
  })

describe('Settings > Plugins > Install asks for permissions', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'installing a plugin that requests permissions lists them, installs only after Grant and install, and it runs isolated',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sources = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-grants-' })
          const source = path.join(sources, 'vault')
          yield* writeVault(source)
          // The plugin these panels install runs isolated and is granted no `net`: on a host that cannot take the network
          // away (the GitHub runner forbids unprivileged user namespaces) it is refused at load, so this installation runs
          // such plugins with the network anyway. The isolation suite holds the denial.
          const { paths, open, pageErrors } = yield* openLiveSession('[]', { env: { NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK: '1' } })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `plugin-grants-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Plugins')
            yield* click(page, 'button', 'Install')
            yield* fill(page, '#plugin-install-source', source)
            yield* Effect.promise(() => page.locator('#plugin-install-submit').click())

            // Nothing is installed yet: the dialog lists what the plugin asks for.
            yield* seeAttached(page, '#plugin-install-permissions [data-permission="secret:TOKEN"]')
            yield* seeAttached(page, '#plugin-install-permissions [data-permission="fs.write:$data"]')
            yield* seeAttached(page, '#plugin-install-grant')
            yield* shoot('01-permissions')

            yield* Effect.promise(() => page.locator('#plugin-install-grant').click())
            yield* seeText(page, '#plugin-notice', 'Installed vault 1.0.0')
            yield* seeText(page, '#plugin-sheet-title', 'Vault')
            yield* shoot('02-installed')

            yield* click(page, 'button', 'Remove plugin')
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            yield* seeText(page, '#plugin-notice', 'Removed vault')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
