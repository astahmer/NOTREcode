// @vitest-environment happy-dom
import { RevealListRow } from '@notrecode/web-plugin/keyboard-list'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { themeCatalog } from '@notrecode/themes'
import { Effect } from 'effect'
import { HtmlCommand } from '@effect/ui/html'
import {
  FocusInput,
  LoadTools,
  PaletteEvents,
  PaletteMessage,
  PaletteNoDeps,
  type PaletteProps,
  ReadRows,
  ReadScopes,
} from '../src/web/views/palette-component.ts'
import { loadShellActions, type PaletteContext } from '../src/web/views/palette.ts'
import { loadPaletteTools } from '../src/web/views/palette-tools.ts'

/**
 * The palette's theme quick pick, as VS Code's `Preferences: Color Theme` works: `Change theme…` and `Appearance` lead to
 * one page of themes, every row previews the theme (or the scheme) as the arrows move over it — painted on the page,
 * saved by nothing — Enter runs the row it is on, and Escape puts back the theme the page had (owner round 41).
 */

const context: PaletteContext = {
  threadId: 't1',
  followedThreadId: 't1',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: true,
  canSend: false,
  canAttach: true,
  enabledPlugins: [],
  pluginsLoaded: false,
}

const props = (seed: Partial<PaletteProps> = {}): PaletteProps => ({
  query: '',
  tool: '',
  error: '',
  context,
  object: null,
  objectOnly: false,
  sheet: false,
  needsReload: false,
  capture: null,
  ...seed,
})

const input = Locator.attr('id', 'palette-input')
const row = (key: string) => Locator.attr('data-value', key)
const themeRead = ReadRows.make({ name: 'theme.choose', operation: 'ui.contributions', input: { evaluated: false } })
/** A choice of the quick pick, run as the command it names. */
const choose = (input: { readonly mode?: string } | { readonly name: string }) => ({ id: 'page.theme.choose', input })

/** A palette open on `query`, its tools, its field focus and its scope rows answered: what a person sees after typing. */
const opened = (query: string) =>
  Effect.gen(function* () {
    yield* loadShellActions
    yield* loadPaletteTools
    const s = yield* HtmlScene.make(PaletteNoDeps, props({ query }))

    s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] }))
      .resolve(FocusInput, PaletteMessage.Focused())
      .resolve(ReadScopes, PaletteMessage.ScopesFound({ query, read: { scopes: [], rows: {}, error: '', failures: {} } }))
    return s
  })

/** The quick pick open on its page, with the plugin's themes read: the list a person arrows through. */
const openedPage = () =>
  Effect.gen(function* () {
    const s = yield* opened('theme')

    s.resolve(themeRead, PaletteMessage.RowsRead({ name: 'theme.choose', answer: themeCatalog }))
    s.click(row('action:theme.choose:page:pick'))
      .resolve(HtmlCommand.Focus, { found: true })
      .resolve(ReadScopes, PaletteMessage.ScopesFound({ query: '', read: { scopes: [], rows: {}, error: '', failures: {} } }))
    return s
  })

describe('the palette’s theme quick pick', () => {
  it.effect('a query naming themes offers Change theme… and Appearance, and its page lists a plugin’s themes', () =>
    Effect.gen(function* () {
      const s = yield* opened('theme')
      s.expectExact(themeRead).resolve(themeRead, PaletteMessage.RowsRead({ name: 'theme.choose', answer: themeCatalog }))
      // Two ways in, as VS Code's Preferences: Color Theme and Raycast's Appearance name one picker.
      s.expect(row('action:theme.choose:page:pick')).toHaveText(/Change theme…/u)
      s.expect(row('action:theme.choose:page:appearance')).toHaveText(/Appearance/u)
      // Both open that page, and the contributed themes are its rows: a moving one says so.
      s.click(row('action:theme.choose:page:pick'))
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(ReadScopes, PaletteMessage.ScopesFound({ query: '', read: { scopes: [], rows: {}, error: '', failures: {} } }))
      s.expect(row('action:theme.choose:theme:koi-pond')).toHaveText(/Koi Pond.*Animated/u)
      s.expect(row('action:theme.choose:theme:neutral')).toHaveText(/Neutral/u)
      s.expect(row('action:theme.choose:light')).toHaveText(/Theme: light/u)
    }),
  )

  it.effect('previews the theme the arrows move to, and Enter runs the row it is on', () =>
    Effect.gen(function* () {
      const s = yield* openedPage()
      // The page opens on the first row (the light scheme): each arrow press moves onto the next one and paints it.
      s.keydown(input, 'ArrowDown')
        .emitted(PaletteEvents.Previewed({ command: choose({ mode: 'dark' }) }))
        .resolve(RevealListRow, undefined)
      s.keydown(input, 'ArrowDown')
        .emitted(PaletteEvents.Previewed({ command: choose({ mode: 'system' }) }))
        .resolve(RevealListRow, undefined)
      s.keydown(input, 'ArrowDown')
        .emitted(PaletteEvents.Previewed({ command: choose({ name: 'default' }) }))
        .resolve(RevealListRow, undefined)
      // Enter keeps the theme the highlight is on, through the command a click would run.
      s.keydown(input, 'Enter').emitted(PaletteEvents.Ran({ command: choose({ name: 'default' }) }))
    }),
  )

  it.effect('Escape over a previewed theme puts the page back before the palette closes', () =>
    Effect.gen(function* () {
      const s = yield* openedPage()
      s.keydown(input, 'ArrowDown')
        .emitted(PaletteEvents.Previewed({ command: choose({ mode: 'dark' }) }))
        .resolve(RevealListRow, undefined)
      s.keydown(input, 'Escape')
        .emitted(PaletteEvents.Unpreviewed({ command: choose({ mode: 'dark' }) }))
        .emitted(PaletteEvents.Closed())
    }),
  )
})
