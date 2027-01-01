import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { installationHomeOf, readFileSettings } from '../src/cli-settings.ts'

/** A scratch home holding `config.json` with `text`, removed with the test's scope. */
const homeWith = (text: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-cli-settings-' })
    if (text !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), text)

    return home
  })

describe('the pre-boot settings reader', () => {
  it.effect('resolves --home and NOTRECODE_HOME to the same absolute home', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const viaFlag = installationHomeOf({ env: { HOME: '/users/ana' }, path, home: 'homes/a' })
      const viaEnv = installationHomeOf({ env: { HOME: '/users/ana', NOTRECODE_HOME: 'homes/a' }, path })
      assert.strictEqual(viaFlag, viaEnv)
      assert.isTrue(path.isAbsolute(viaFlag ?? ''))
      assert.strictEqual(installationHomeOf({ env: { HOME: '/users/ana' }, path }), '/users/ana/.notrecode')
      assert.isUndefined(installationHomeOf({ env: {}, path }))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('reads tui.mouse and the cli section from one file', () =>
    Effect.gen(function* () {
      const home = yield* homeWith(JSON.stringify({ tui: { mouse: false, composer: { vim: true } }, cli: { defaultInterface: 'tui' } }))
      const read = yield* readFileSettings({ home })
      assert.isFalse(read.settings.tui?.mouse)
      assert.isTrue(read.settings.tui?.composer?.vim)
      assert.strictEqual(read.settings.cli?.defaultInterface, 'tui')
      assert.isUndefined(read.malformed)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads tui.statusLine and tui.terminalTitle with the tui section', () =>
    Effect.gen(function* () {
      const home = yield* homeWith(
        JSON.stringify({
          tui: {
            statusLine: { items: ['model', 'folder'], command: 'echo ready' },
            terminalTitle: { items: ['thread-name', 'project-name'] },
          },
        }),
      )
      const read = yield* readFileSettings({ home })
      assert.deepStrictEqual(read.settings.tui?.statusLine, { items: ['model', 'folder'], command: 'echo ready' })
      assert.deepStrictEqual(read.settings.tui?.terminalTitle, { items: ['thread-name', 'project-name'] })
      assert.isUndefined(read.malformed)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('answers the defaults for a missing file, and names a malformed one', () =>
    Effect.gen(function* () {
      const missing = yield* readFileSettings({ home: yield* homeWith(undefined) })
      assert.deepStrictEqual(missing, { settings: {}, malformed: undefined })
      const home = yield* homeWith('{"cli": {"defaultInterface": 3}}')
      const malformed = yield* readFileSettings({ home })
      assert.deepStrictEqual(malformed.settings, {})
      assert.include(malformed.malformed ?? '', 'config.json')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
