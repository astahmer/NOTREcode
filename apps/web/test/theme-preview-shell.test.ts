// @vitest-environment happy-dom
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { Effect } from 'effect'
import { DrawnLayout } from '../src/web/shell/drawn-layout.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'

/**
 * The shell's half of the palette's theme quick pick (`ThemePart.Preview`): a row preview paints the theme of this page
 * and saves nothing, and however the palette closes — Escape, a press outside it, a command — the page goes back to the
 * theme the installation has (owner round 41).
 */

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shellActions = makeShellActions(Effect.succeed(pageActions))
await Effect.runPromise(shellActions.load)
const shell = makeShellUpdate({ registry, shellActions, dialogs: makeDialogHost() })
const initial = (): ShellModel => shell.init('').model

// `shell.init` reads the theme, quick actions and drawn layout this browser kept from localStorage, and test files share
// one worker's module graph (`isolate: false`): clear what another file may have left, so the installation's default is
// the bare one every case expects.
beforeEach(() => {
  globalThis.localStorage.clear()
  DrawnLayout.clear()
})

/** What a step asked the theme part to paint, if anything. */
const paints = (step: { readonly commands: ReadonlyArray<unknown> }) =>
  step.commands.flatMap(command => {
    // SAFETY: every Command carries `name` and `args` (the Command `Data` all of them share); only PaintTheme's args are read.
    const issued = command as { readonly name: string; readonly args?: { readonly theme?: { readonly name: string } } }
    return issued.name === 'PaintTheme' && issued.args?.theme !== undefined ? [issued.args.theme.name] : []
  })

describe('a theme preview the palette asked for', () => {
  it.effect('paints the previewed theme and leaves the installation’s theme as it was', () =>
    Effect.sync(() => {
      const previewed = shell.update(
        { ...initial(), palette: { ...initial().palette, open: true } },
        ShellMessage.PalettePreviewed({ command: { id: 'page.theme.choose', input: { name: 'koi-pond' } }, ends: false }),
      )
      assert.deepStrictEqual(paints(previewed), ['koi-pond'])
      assert.strictEqual(previewed.model.theme.theme.name, 'default', 'the installation’s choice is not written')
      assert.strictEqual(previewed.model.palettePreview, 'theme.choose')
    }),
  )

  it.effect('closing the palette puts the page’s own theme back, whatever closed it', () =>
    Effect.sync(() => {
      const previewing = shell.update(
        { ...initial(), palette: { ...initial().palette, open: true } },
        ShellMessage.PalettePreviewed({ command: { id: 'page.theme.choose', input: { name: 'koi-pond' } }, ends: false }),
      ).model
      const closed = shell.update(previewing, ShellMessage.ClosedPalette())
      assert.deepStrictEqual(paints(closed), ['default'])
      assert.strictEqual(closed.model.palettePreview, '')
      assert.isFalse(closed.model.palette.open)
    }),
  )

  it.effect('leaving the row previews nothing further, and paints nothing when nothing was previewed', () =>
    Effect.sync(() => {
      const idle = shell.update(initial(), ShellMessage.PalettePreviewed({ command: { id: 'page.theme.choose', input: {} }, ends: true }))
      assert.deepStrictEqual(paints(idle), [])
      assert.strictEqual(idle.model.palettePreview, '')
    }),
  )
})
