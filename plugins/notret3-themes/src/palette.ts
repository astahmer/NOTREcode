import type { ThemeContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The palette document: one theme's colours as plain data in t3code's minimal palette shape (`name`, `appearance`,
 * `canvas`, `accent`, `colors`), with an optional `variants` for the other appearance and an optional `syntax` record
 * (token name -> colour) carried through for renderers that take syntax colours. `colors` uses t3code's role names;
 * `loadPaletteThemes` maps them onto NOTREcode's seventeen theme roles.
 */

const PaletteColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/iu))
const PaletteColors = Schema.Record(Schema.String, PaletteColor)

export const PaletteDocument = Schema.Struct({
  name: Schema.NonEmptyString,
  appearance: Schema.Literals(['light', 'dark']),
  canvas: PaletteColor,
  accent: PaletteColor,
  colors: PaletteColors,
  /** The other appearance's role overrides, when one document paints both schemes (t3code's `variants`). */
  variants: Schema.optionalKey(
    Schema.Struct({
      light: Schema.optionalKey(PaletteColors),
      dark: Schema.optionalKey(PaletteColors),
    }),
  ),
  /** Terminal and code syntax colours by token name, passed through unchanged. */
  syntax: Schema.optionalKey(Schema.Record(Schema.String, PaletteColor)),
})

/** t3code's standard palette roles for what a minimal document leaves out; our five documents fill every role. */
const fallbackRoles: Readonly<Record<'light' | 'dark', Readonly<Record<string, string>>>> = {
  light: {
    canvas: '#fcfcfc',
    sidebar: '#fafafa',
    surface: '#ffffff',
    surfaceRaised: '#fcfcfc',
    muted: '#fafafa',
    border: '#e4e4e7',
    input: '#d4d4d8',
    text: '#27272a',
    textMuted: '#71717b',
    mutedForeground: '#71717b',
    placeholder: '#71717b',
    accent: '#1b4ed8',
    accentForeground: '#ffffff',
    warning: '#fe9a00',
    error: '#fb2c36',
  },
  dark: {
    canvas: '#0a0a0a',
    sidebar: '#000000',
    surface: '#111111',
    surfaceRaised: '#111111',
    muted: '#111111',
    border: '#191919',
    input: '#1e1e1e',
    text: '#f5f5f5',
    textMuted: '#818181',
    mutedForeground: '#818181',
    placeholder: '#818181',
    accent: '#346bf1',
    accentForeground: '#ffffff',
    warning: '#fe9a00',
    error: '#fb414a',
  },
}

/** t3code's `index.css` keeps success and info fixed across its palettes (emerald-500 and blue-500). */
const fixedStatus = { success: '#10b981', info: '#3b82f6' } as const

const lowerColors = (colors: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
  const lowered: Record<string, string> = {}
  for (const [role, color] of Object.entries(colors)) lowered[role] = color.toLowerCase()
  return lowered
}

const wcag = (scheme: 'light' | 'dark', colors: Readonly<Record<string, string>>) => {
  const color = (role: string, fallback: string) => colors[role] ?? fallback
  return {
    bg: color('canvas', fixedStatus.info),
    panel: color('sidebar', '#000000'),
    raised: scheme === 'light' ? color('surface', '#ffffff') : color('surfaceRaised', '#ffffff'),
    selected: color('muted', '#ffffff'),
    line: color('border', '#ffffff'),
    border: color('input', '#ffffff'),
    borderStrong: color('input', '#ffffff'),
    strong: color('textMuted', '#ffffff'),
    faint: color('placeholder', '#ffffff'),
    muted: color('mutedForeground', '#ffffff'),
    text: color('text', '#ffffff'),
    accent: color('accent', fixedStatus.info),
    onAccent: color('accentForeground', '#ffffff'),
    success: color('success', fixedStatus.success),
    warning: color('warning', '#fe9a00'),
    danger: color('error', '#fb2c36'),
    info: color('info', fixedStatus.info),
  }
}

/**
 * Load palette documents as Theme contributions. Every entry is keyed by its theme id and decoded with
 * `PaletteDocument`; each scheme's t3code role names are mapped onto NOTREcode's seventeen roles, `syntax` is carried
 * through, and provenance names the source and licence. A document without `variants` paints its one appearance.
 */
export const loadPaletteThemes = (options: {
  readonly plugin: string
  readonly palettes: Readonly<Record<string, unknown>>
  readonly source: string
  readonly license: string
}): ReadonlyArray<ThemeContribution> => {
  const themes: Array<ThemeContribution> = []
  for (const [id, raw] of Object.entries(options.palettes)) {
    const document = Schema.decodeUnknownSync(PaletteDocument)(raw)
    const baseColors = lowerColors({ ...fallbackRoles[document.appearance], canvas: document.canvas, accent: document.accent, ...document.colors })
    const other = document.appearance === 'light' ? 'dark' : 'light'
    const variant = document.variants?.[other]
    const schemes: { light?: { colors: ReturnType<typeof wcag> }; dark?: { colors: ReturnType<typeof wcag> } } = {}
    if (document.appearance === 'light') schemes.light = { colors: wcag('light', baseColors) }
    else schemes.dark = { colors: wcag('dark', baseColors) }
    if (variant !== undefined) {
      const colors = lowerColors({ ...fallbackRoles[other], ...variant })
      if (other === 'light') schemes.light = { colors: wcag('light', colors) }
      else schemes.dark = { colors: wcag('dark', colors) }
    }
    themes.push({
      _tag: 'Theme',
      plugin: options.plugin,
      id,
      title: document.name,
      provenance: { source: `${options.source} (${id})`, license: options.license },
      ...schemes,
      ...(document.syntax === undefined ? {} : { syntax: document.syntax }),
    })
  }
  return themes
}
