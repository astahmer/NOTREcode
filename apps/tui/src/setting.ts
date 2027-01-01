import { type FileSettingsRead, installationHomeOf, readFileSettings, type TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import type { TuiKeymapBinding } from './app/model.ts'
import type { StatusLineSetting, TerminalTitleSetting } from '@notrecode/runtime-contracts/status-line'
import { Effect, Path } from 'effect'

/** What `notre tui` reads from the installation's config before it draws: the mouse default, the composer's Vim mode, status items and lines, and the next launch's interface. */
export interface TuiFileSection {
  /** `tui.mouse`: clicks and wheel scrolling, on unless the person turned them off; `undefined` when unset. */
  readonly mouse: boolean | undefined
  /** `tui.composer.vim`: modal Vim editing in the composer, off unless the person turned it on; `undefined` when unset. */
  readonly vim: boolean | undefined
  /** `cli.defaultInterface`: what bare `notre` opens on the next launch (`repl` or `tui`); `undefined` when unset. */
  readonly interfaceMode: 'repl' | 'tui' | undefined
  /** `tui.statusItems`: hidden status items this status line draws anyway (the sharing chip); empty when unset. */
  readonly statusItems: ReadonlyArray<string>
  /** `tui.statusLine`: ordered status line items and optional command; null when unset. */
  readonly statusLine: StatusLineSetting | null
  /** `tui.terminalTitle`: ordered terminal title items; null when unset (off). */
  readonly terminalTitle: TerminalTitleSetting | null
  /** `tui.look`: how the frame draws; `{}` when unset (the panes look). */
  readonly look: TuiLook
  /** The `tui` bindings of the active `web.keymapActive.tui` preset and `web.keymapBindings`, overrides first; empty when unset. */
  readonly keymap: ReadonlyArray<TuiKeymapBinding>
}

/**
 * The bindings the TUI runs from the shared keymap settings: the presets `web.keymapPresets` declares, the one
 * `web.keymapActive.tui` names and the person's `web.keymapBindings`, resolved for the `tui` surface the way the web shell
 * resolves its own. A value that does not decode counts as unset. The keymap contract loads only when a keymap is set, so
 * a terminal without one starts without it (the thin TUI's size budget, `apps/cli/test/thin-import-graph.test.ts`).
 */
export const tuiKeymapOf = (settings: FileSettingsRead['settings']): Effect.Effect<ReadonlyArray<TuiKeymapBinding>> =>
  settings.web?.keymapActive === undefined && settings.web?.keymapBindings === undefined
    ? Effect.succeed([])
    : Effect.promise(() => import('@notrecode/runtime-contracts/keymap')).pipe(
        Effect.map(keymap =>
          keymap
            .resolveKeymap({
              presets: keymap.decodeKeymapPresets(settings.web?.keymapPresets),
              active: keymap.decodeKeymapActive(settings.web?.keymapActive),
              overrides: keymap.decodeKeymapBindings(settings.web?.keymapBindings),
              surface: 'tui',
            })
            .bindings.map(binding => ({
              key: binding.key,
              command: binding.command,
              input: binding.input ?? {},
              inComposer: keymap.whenHolds(binding.when, { composerFocus: true }),
              elsewhere: keymap.whenHolds(binding.when, { composerFocus: false }),
            })),
        ),
      )

/**
 * The `tui` section of the installation's config.json, in one read. Unreadable means unset.
 *
 * Read through `readFileSettings`, never through `@notrecode/runtime`'s `runtimePaths`/`loadInstallation`: the thin client
 * is bundled without a project runtime (`apps/cli/test/thin-import-graph.test.ts` pins that), and both of this package's
 * commands want the same answer, so there is one reader: a setting it drops never reaches the loop, which is how
 * `tui.statusItems` once worked only in this package's own entry.
 */
export const tuiFileSection = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const read = yield* readFileSettings({ home: installationHomeOf({ env, path }) })

    return {
      mouse: read.settings.tui?.mouse,
      vim: read.settings.tui?.composer?.vim,
      interfaceMode: read.settings.cli?.defaultInterface,
      statusItems: read.settings.tui?.statusItems ?? [],
      statusLine: read.settings.tui?.statusLine ?? null,
      terminalTitle: read.settings.tui?.terminalTitle ?? null,
      look: read.settings.tui?.look ?? {},
      keymap: yield* tuiKeymapOf(read.settings),
    } satisfies TuiFileSection
  }).pipe(
    Effect.orElseSucceed((): TuiFileSection => ({
      mouse: undefined,
      vim: undefined,
      interfaceMode: undefined,
      statusItems: [],
      statusLine: null,
      terminalTitle: null,
      look: {},
      keymap: [],
    })),
  )
