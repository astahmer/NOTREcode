import { installationHomeOf, readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { Effect, Path } from 'effect'

/** What `notre tui` reads from the installation's `tui` section before it draws: the mouse default and the extra status items. */
export interface TuiFileSection {
  /** `tui.mouse`: clicks and wheel scrolling, on unless the person turned them off; `undefined` when unset. */
  readonly mouse: boolean | undefined
  /** `tui.statusItems`: hidden status items this status line draws anyway (the sharing chip); empty when unset. */
  readonly statusItems: ReadonlyArray<string>
}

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

    return { mouse: read.settings.tui?.mouse, statusItems: read.settings.tui?.statusItems ?? [] } satisfies TuiFileSection
  }).pipe(Effect.orElseSucceed((): TuiFileSection => ({ mouse: undefined, statusItems: [] })))
