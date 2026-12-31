import { themeQuietMarker } from '@notrecode/design/theme'
import { Option, Schema } from 'effect'

/**
 * The page's theme: a scheme (`system`, `light`, `dark`), a theme by id (a built-in one of the NOTREcode preset, or one a
 * plugin contributes: `ui.contributions` `Theme`), and whether its decoration may move. It is painted as two attributes
 * on `<html>` the preset's conditions read (`data-scheme`, `data-theme`), so every `--notre-*` variable and every class
 * follows at once; a contributed theme adds its own `--notre-color-*` rules for the same attributes
 * (`@notrecode/design/theme`). Plugin frames get the new tokens through `notre.theme` (`@notrecode/docklayout/sources`). The
 * installation's choice is `web.theme`; the last one painted, and a contributed theme's rules, are kept in
 * `localStorage` so the next load paints them before the first frame.
 */
export const themeModes = ['system', 'light', 'dark'] as const
export const themeNames = ['default', 'warm', 'contrast'] as const

/** The frame caps a moving decoration can draw at; none picked, each decoration uses its own (60 for the themes plugin's). */
const frameRates = [15, 24, 30, 60] as const
export const FrameRate = Schema.Literals(frameRates)

/** `name` is a theme id; the installation's `web.theme` Schema holds it to what a selector carries. */
export const WebTheme = Schema.Struct({
  mode: Schema.Literals(themeModes),
  name: Schema.String,
  motion: Schema.optionalKey(Schema.Boolean),
  fps: Schema.optionalKey(FrameRate),
})
export type WebTheme = typeof WebTheme.Type

export const modeLabels = { system: 'System', light: 'Light', dark: 'Dark' } satisfies Readonly<Record<WebTheme['mode'], string>>

/** Whether a theme id is one the preset paints itself; any other is a plugin's. */
const isBuiltIn = (name: string) => themeNames.some(builtIn => builtIn === name)

const storageKey = 'notrecode.theme'
/** A contributed theme's rules, as painted last (`theme-painter.ts` writes them). */
const cssKey = 'notrecode.theme.css'
const styleId = 'notre-theme-contributed'
const darkQuery = '(prefers-color-scheme: dark)'

const defaultTheme: WebTheme = { mode: 'system', name: 'default' }

const decodeTheme = (value: unknown): Option.Option<WebTheme> => Schema.decodeUnknownOption(WebTheme)(value)

/** The theme this browser painted last (a page reload paints it before the installation's value arrives). */
const storedTheme = (): WebTheme => {
  try {
    const text = globalThis.localStorage?.getItem(storageKey)
    if (text === null || text === undefined) return defaultTheme
    return Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(WebTheme))(text), () => defaultTheme)
  } catch {
    return defaultTheme
  }
}

const systemScheme = (): 'light' | 'dark' => (globalThis.matchMedia?.(darkQuery).matches === true ? 'dark' : 'light')

/** The scheme a theme paints now. */
const schemeOf = (theme: WebTheme): 'light' | 'dark' => (theme.mode === 'system' ? systemScheme() : theme.mode)

/** The rules painted last; they name their theme in every selector, so they are kept only for that theme. */
const cachedCss = (name: string): string | undefined => {
  try {
    const css = globalThis.localStorage?.getItem(cssKey) ?? undefined
    return css?.includes(`[data-theme="${name}"]`) === true ? css : undefined
  } catch {
    return undefined
  }
}

const writeStyle = (css: string) => {
  // A quiet theme's rules (`themeQuietMarker`) also says so on `<html>`, for the rules that cannot ride on a colour (the composer's one line).
  document.documentElement.toggleAttribute('data-theme-quiet', css.includes(themeQuietMarker))
  const found = document.getElementById(styleId)
  const style = found ?? document.head.appendChild(Object.assign(document.createElement('style'), { id: styleId }))
  if (style.textContent !== css) style.textContent = css
}

/** Paints one scheme: `data-scheme` the preset's conditions read, `color-scheme` for native controls and scrollbars, the browser bar's color from the painted sidebar surface. */
const paintScheme = (scheme: 'light' | 'dark'): void => {
  const root = globalThis.document?.documentElement
  if (root === undefined) return
  root.dataset['scheme'] = scheme
  root.style.colorScheme = scheme
  const surface = getComputedStyle(root).getPropertyValue('--notre-color-bg-sidebar').trim()
  if (surface !== '') for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.setAttribute('content', surface)
}

/**
 * Paints a theme: its scheme always (a named theme needs it to pick its dark values), `data-theme` for a named one, and the
 * person's mode as `data-scheme-mode`.
 */
const applyTheme = (theme: WebTheme): void => {
  const root = globalThis.document?.documentElement
  if (root === undefined) return
  root.dataset['schemeMode'] = theme.mode
  if (theme.name === 'default') delete root.dataset['theme']
  else root.dataset['theme'] = theme.name
  const cached = isBuiltIn(theme.name) ? undefined : cachedCss(theme.name)
  if (cached !== undefined) writeStyle(cached)
  paintScheme(schemeOf(theme))
  try {
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(theme))
  } catch {
    // Storage refused (private mode, quota): the installation's value still repaints the next load.
  }
}

/** Calls back when the operating system's scheme changes; the returned function stops listening. */
const onSystemScheme = (listener: () => void): (() => void) => {
  const query = globalThis.matchMedia?.(darkQuery)
  if (query === undefined) return () => undefined
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

/** The theme a profile's words ask for: a mode, a colour name, or nothing when they name neither. */
interface ThemeWords {
  readonly mode?: WebTheme['mode']
  readonly name?: (typeof themeNames)[number]
}

/** The words that name a theme, in the order their precedence reads: `contrast` wins over `warm`, `warm` over the rest. */
const themeWords = [
  ['contrast', 'contrast'],
  ['warm', 'warm'],
  ['graphite', 'default'],
  ['default', 'default'],
] as const satisfies ReadonlyArray<readonly [string, (typeof themeNames)[number]]>

/** Theme words a profile may carry (`"dark"`, `"warm"`, `"light high-contrast"`, `"graphite"`): what they ask, if anything. */
const fromWords = (text: string): ThemeWords => {
  const words = text.toLowerCase().split(/[^a-z]+/u)
  const mode = themeModes.find(candidate => words.includes(candidate))
  const name = themeWords.find(([word]) => words.includes(word))?.[1]
  return { ...(mode === undefined ? {} : { mode }), ...(name === undefined ? {} : { name }) }
}

/** The next scheme of the switch: system → light → dark → system. */
const nextMode = (mode: WebTheme['mode']): WebTheme['mode'] => (mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system')

/** Reading, painting and following the page's theme. */
export class PageTheme {
  static readonly decode = decodeTheme
  static readonly stored = storedTheme
  static readonly systemScheme = systemScheme
  static readonly schemeOf = schemeOf
  static readonly apply = applyTheme
  static readonly paintScheme = paintScheme
  static readonly cssKey = cssKey
  static readonly writeCss = writeStyle
  static readonly isBuiltIn = isBuiltIn
  static readonly onSystemScheme = onSystemScheme
  static readonly nextMode = nextMode
  static readonly fromWords = fromWords
}
