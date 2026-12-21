import { ThemeColors } from '@notrecode/design/theme'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { loadChunk } from './chunk-load.ts'
import { KernelClient } from './client.ts'
import { describeError } from './errors.ts'
import { pageThemeDecorations, type ThemeDecorationsTable } from './page-sources.ts'
import { isThemeDecoration } from './theme-decoration.ts'
import { PageTheme, type WebTheme } from './theme.ts'
import { Effect } from 'effect'

/**
 * A contributed theme painted, as a lazy chunk the theme part loads the first time one shows: its `Theme` entry from
 * `ui.contributions`, its rules (`ThemeColors.css`) painted and kept for the next load, and its decoration.
 *
 * The one decoration a contributed theme draws (dshfiles' backdrop): a fixed layer behind the page, which shows only
 * through the panes that let it (`data-decorated` on `<html>`: the conversation's pane, under its reading veil, see
 * base.css). A lazy chunk of its own, with the decorations table it reads, loaded the first time a decorated theme shows.
 */
interface Shown {
  readonly key: string
  readonly stop: () => void
}

type DecorationsTable = () => Promise<ThemeDecorationsTable>

const hostId = 'notre-theme-decoration'
let shown: Shown | undefined

const host = () => {
  const found = document.getElementById(hostId)
  if (found !== null) return found
  const element = document.createElement('div')
  element.id = hostId
  element.setAttribute('aria-hidden', 'true')
  document.body.prepend(element)
  return element
}

const hide = () => {
  shown?.stop()
  shown = undefined
  delete document.documentElement.dataset['decorated']
  document.getElementById(hostId)?.remove()
}

/**
 * Draws a theme's decoration, or takes the current one down for `undefined`; the same request again is a no-op, and one
 * no longer `current` once its chunk arrives draws nothing. A chunk the server no longer has (a build replaced under the
 * open page) or a decoration that throws leaves the theme's colours without a decoration, never a dead page. Answers
 * whether a decoration is up.
 */
const showDecoration = Effect.fn('theme decoration show')(function* (request: {
  readonly decoration: { readonly module: string; readonly name: string } | undefined
  readonly scheme: 'light' | 'dark'
  readonly moving: boolean
  readonly current: () => boolean
  readonly frameRate: number
  readonly decorations: DecorationsTable
}) {
  const decoration = request.decoration
  if (decoration === undefined) {
    hide()
    return false
  }
  const key = `${decoration.module}#${decoration.name}#${request.scheme}#${String(request.moving)}#${String(request.frameRate)}`
  if (shown?.key === key) return true
  const drawn = yield* Effect.gen(function* () {
    const themeDecorations = yield* loadChunk(request.decorations)
    const load = Object.entries(themeDecorations).find(([specifier]) => specifier === decoration.module)?.[1]
    const module = load === undefined ? undefined : yield* loadChunk(load)
    if (!request.current()) return shown !== undefined
    hide()
    if (module === undefined || !isThemeDecoration(module.default)) return false
    const decorate = module.default.decorate
    const stop = yield* Effect.try(() =>
      decorate({ host: host(), name: decoration.name, scheme: request.scheme, moving: request.moving, frameRate: request.frameRate }),
    )

    shown = { key, stop }
    document.documentElement.dataset['decorated'] = ''
    return true
  }).pipe(
    Effect.catch(error =>
      Effect.sync(() => {
        hide()
        console.warn(`The "${decoration.name}" theme shows its colours without its picture: ${describeError(error)}`)
        return false
      }),
    ),
  )

  return drawn
})

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

/**
 * Paints `theme`: a contributed one's rules and decoration for the scheme painted (moving unless the person turned
 * motion off or the system asks for reduced motion: picking an animated theme is the opt-in); a built-in one, or one no plugin contributes any more, takes the decoration down. A paint
 * no longer `current` (a newer one started while it read the contributions) paints nothing. Answers whether a
 * decoration is up.
 */
export const paintTheme = Effect.fn('theme paint')(function* (request: {
  readonly theme: WebTheme
  readonly current: () => boolean
  readonly decorations?: DecorationsTable | undefined
}) {
  const theme = request.theme
  const entries = PageTheme.isBuiltIn(theme.name) ? [] : yield* KernelClient.use(client => client.invoke(uiContributions, {}))
  if (!request.current()) return shown !== undefined
  const entry = entries.find(found => found._tag === 'Theme' && found.id === theme.name)
  if (entry?._tag !== 'Theme') {
    hide()
    return false
  }
  const css = ThemeColors.css({ id: entry.id, light: entry.light?.colors, dark: entry.dark?.colors })
  PageTheme.writeCss(css)
  // Kept for the next load, which paints it before the page connects; then once more, so the browser bar takes its colour.
  yield* Effect.try(() => globalThis.localStorage?.setItem(PageTheme.cssKey, css)).pipe(Effect.ignore)
  PageTheme.apply(theme)
  // A theme made for one scheme paints that one whatever the mode, as a dark-only VS Code theme makes the window dark:
  // the other half has no colours and no picture.
  const wanted = PageTheme.schemeOf(theme)
  const scheme = entry[wanted] === undefined ? (wanted === 'light' ? 'dark' : 'light') : wanted
  if (scheme !== wanted) PageTheme.paintScheme(scheme)
  const decoration = entry[scheme]?.decoration
  // The theme's own budget, which the person's pick beside Motion may lower, never raise.
  const budget = decoration?.animation?.fps ?? 0
  return yield* showDecoration({
    decoration,
    scheme,
    moving: budget > 0 && theme.motion !== false && !reducedMotion(),
    frameRate: theme.fps === undefined ? budget : Math.min(theme.fps, budget),
    current: request.current,
    decorations: request.decorations ?? pageThemeDecorations.load,
  })
})
