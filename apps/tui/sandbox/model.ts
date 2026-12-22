import type { ScreenAvailability } from '@notrecode/cli-plugin/tui'
import type { PluginScenes } from '@notrecode/cli-plugin/testing/scenes/contracts'
import type { SceneIndexEntry } from '@notrecode/cli-plugin/testing/scenes/discovery'
import type { ScreenSpec } from '../src/app/screens/spec.ts'
import { Text } from '../src/render/text.ts'

/**
 * The TUI scene picker's state (`plans/sandbox.md` §4.6, §5C): every registered screen with the scenes its plugin declares,
 * the one scene the arrow keys select, and the frame the picker draws. Pure and Node-safe — no terminal, no Effect — so a
 * test proves the list, the selection and the frame without running the TUI.
 *
 * A scene names its plugin, so a scene opens the screen whose id is that plugin: `plugins/health/ui/scenes.ts` (Health) and `plugins/usage/ui/scenes.ts` (Usage)
 * declares the `health` scenes and `plugins/health/src/tui/health.ts` is the real screen they preview. A screen
 * nobody declared scenes for is listed as uncovered: the picker never hides a screen it can open. The viewer lists the
 * plugin screens a scene names (it loads their modules first), then the screens TUI core registers.
 */

/** One declared scene under the TUI screen it opens: the fixture data, and the screen that renders it. */
export interface SandboxScene {
  readonly screen: ScreenSpec
  readonly scene: PluginScenes['scenes'][number]
}

/** One registered screen and the scenes it has; `scenes` is empty for a screen no plugin declared scenes for. */
export interface SandboxScreen {
  readonly screen: ScreenSpec
  readonly scenes: ReadonlyArray<SandboxScene>
}

/** What the picker draws: the grouped screens, the selected scene row, and the terminal it has to fit. */
export interface SandboxFrame {
  readonly screens: ReadonlyArray<SandboxScreen>
  /** The index into `rows`, never the grouped screens: arrows move scene rows only. */
  readonly selected: number
  readonly columns: number
  readonly rows: number
}

const minimum = { columns: 40, rows: 8 }

/**
 * The picker's facts: the rows a screen declares, its scenes under it, and the frame. `screens` keeps the registry's order
 * (the core registry's order), and a scene row is reachable only when its screen exists, so `enter` can never open a
 * screen the runtime does not know.
 */
export class Sandbox {
  /**
   * The screens a scene can open: a screen whose own guard refuses (a thread-gated `/portals` with no thread open) would
   * answer its slash command with nothing, so the picker leaves it out instead of offering a row that opens nothing.
   */
  static readonly openable = (screens: ReadonlyArray<ScreenSpec>, availability: ScreenAvailability): ReadonlyArray<ScreenSpec> =>
    screens.filter(screen => screen.when === undefined || screen.when(availability))

  /** Every registered screen with its scenes, in registry order: a screen with no declaration keeps an empty list. */
  static readonly screens = (input: {
    readonly screens: ReadonlyArray<ScreenSpec>
    readonly index: ReadonlyArray<SceneIndexEntry>
  }): ReadonlyArray<SandboxScreen> =>
    input.screens.map(screen => {
      const declared = input.index.find(entry => entry.scenes.plugin === screen.id)?.scenes.scenes ?? []
      return { screen, scenes: declared.map(scene => ({ screen, scene })) }
    })

  /** The scene rows arrows move through: a screen header or a "(no scenes)" line is never selectable. */
  static readonly rows = (screens: ReadonlyArray<SandboxScreen>): ReadonlyArray<SandboxScene> => screens.flatMap(group => group.scenes)

  /** The next selected row, wrapping at both ends; an empty list keeps 0. */
  static readonly move = (rows: ReadonlyArray<SandboxScene>, selected: number, delta: number): number =>
    rows.length === 0 ? 0 : (selected + delta + rows.length) % rows.length

  /** The scene `enter` opens, or nothing when no plugin declared one. */
  static readonly selectedScene = (screens: ReadonlyArray<SandboxScreen>, selected: number): SandboxScene | undefined => Sandbox.rows(screens)[selected]

  /**
   * The picker as text, cut to the terminal: a header, one header line per screen with its scene rows, and the keys. The
   * window scrolls to keep the selected row visible, and a terminal too small to show a row says what to resize instead
   * of drawing a frame nobody can read.
   */
  static readonly draw = (frame: SandboxFrame): string => {
    if (frame.columns < minimum.columns || frame.rows < minimum.rows)
      return `the scene picker needs a ${minimum.columns}x${minimum.rows} terminal; this one is ${frame.columns}x${frame.rows}. Resize the terminal, then run \`node --run sandbox:tui\` again.`
    const scenes = Sandbox.rows(frame.screens)
    const idWidth = Math.max(0, ...scenes.map(entry => entry.scene.id.length))
    const stateWidth = Math.max(0, ...scenes.map(entry => entry.scene.state.length))
    const body: Array<{ readonly text: string; readonly scene: number | undefined }> = []
    for (const group of frame.screens) {
      body.push({ text: `  ${group.screen.title}  /${group.screen.slash}`, scene: undefined })
      if (group.scenes.length === 0) body.push({ text: '    (no scenes declared)', scene: undefined })
      for (const entry of group.scenes) {
        const own = scenes.indexOf(entry)
        const marker = own === frame.selected ? '›' : ' '
        body.push({
          text: `    ${marker} ${entry.scene.id.padEnd(idWidth)}  ${entry.scene.state.padEnd(stateWidth)}  ${entry.scene.label}`,
          scene: own,
        })
      }
    }
    const header = `notrecode TUI scenes · ${frame.screens.length} screens · ${scenes.length} scenes`
    const footer = '↑↓ move · enter open · q quit'
    if (body.length === 0) return [header, '', '  no scenes declared in this checkout: add plugins/<id>/ui/scenes.ts.', '', footer].join('\n')
    const visible = Math.max(1, frame.rows - 4)
    const at = Math.max(
      0,
      body.findIndex(line => line.scene === frame.selected),
    )
    const offset = Math.min(Math.max(0, at - visible + 1), Math.max(0, body.length - visible))
    const lines = [header, '', ...body.slice(offset, offset + visible).map(line => line.text), '', footer]
    return lines.map(line => Text.truncate(line, frame.columns)).join('\n')
  }
}
