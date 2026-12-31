import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { tuiFileSection } from '../src/setting.ts'

/**
 * `tui.statusItems` names the hidden status items the TUI's status line draws anyway (the sharing chip,
 * `plugin-manager.sharing-mode`, plans/work/multiplayer.md M44). The setting was once read only by `apps/tui/src/main.ts`:
 * `notre tui` starts the loop from `cli/thin-tui.ts` (local and `--url` to a shared server) or from `cli/in-process.ts`
 * (the in-process fallback and `--url` to a plain `notre serve`), and neither read or passed it, so the chip a person
 * turned on never drew in the TUI they run. The read is pinned here, the hand-off below.
 */
describe('notre tui reads tui.statusItems', () => {
  it.effect('the thin entry reads tui.statusItems with tui.mouse, and an unset or unreadable file is empty', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'tui-status-items-' })

      const unset = yield* tuiFileSection({ NOTRECODE_HOME: home })
      assert.deepStrictEqual(
        unset,
        { mouse: undefined, vim: undefined, interfaceMode: undefined, statusItems: [], statusLine: null, terminalTitle: null, look: {}, keymap: [] },
        'no config.json: the defaults, no hidden item',
      )

      yield* fs.writeFileString(
        path.join(home, 'config.json'),
        JSON.stringify({
          cli: { defaultInterface: 'tui' },
          tui: { mouse: false, composer: { vim: true }, statusItems: ['plugin-manager.sharing-mode'] },
        }),
      )
      const set = yield* tuiFileSection({ NOTRECODE_HOME: home })
      assert.deepStrictEqual(set, {
        mouse: false,
        vim: true,
        interfaceMode: 'tui',
        statusItems: ['plugin-manager.sharing-mode'],
        statusLine: null,
        terminalTitle: null,
        look: {},
        keymap: [],
      })

      yield* fs.writeFileString(path.join(home, 'config.json'), '{ not json')
      const malformed = yield* tuiFileSection({ NOTRECODE_HOME: home })
      assert.deepStrictEqual(
        malformed,
        { mouse: undefined, vim: undefined, interfaceMode: undefined, statusItems: [], statusLine: null, terminalTitle: null, look: {}, keymap: [] },
        'a malformed file is the defaults, not a failed start',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Every loop `notre tui` starts gets the list: a `runTui(...)` call, or the options object one is built from, that
  // leaves it out is an entry where the chip silently never draws. A source read, because driving each entry needs a
  // terminal, a shared server or a booted kernel, and what goes wrong is one forgotten field.
  it.effect('every runTui call in notre tui hands the loop statusItems', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const src = path.join(import.meta.dirname, '..', 'src')
      for (const file of ['cli/thin-tui.ts', 'cli/in-process.ts']) {
        const text = yield* fs.readFileString(path.join(src, file))
        const calls = [...text.matchAll(/runTui\(\{([^}]*)\}/gu)].map(match => match[1] ?? '')
        const base = /const base = \{([^}]*)\}/u.exec(text)?.[1]
        const options = base === undefined ? calls : [...calls, base]
        assert.isAbove(options.length, 0, `${file} starts a loop`)
        for (const body of options) {
          assert.include(body, 'statusItems', `${file}: a runTui call without statusItems`)
          assert.include(body, 'vim', `${file}: a runTui call without vim`)
          assert.include(body, 'interfaceMode', `${file}: a runTui call without interfaceMode`)
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
