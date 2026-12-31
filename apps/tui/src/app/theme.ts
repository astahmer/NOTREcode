import { type DesignResolveOptions, type DesignStyle, resolveDesignStyle } from '../render/design-style.ts'
import type { Rgb, Style } from '../render/style.ts'

/** Named styles the views draw with, resolved from the shared notrecode design tokens (`@notrecode/design/tokens`). */
export interface Theme {
  readonly text: Style
  readonly muted: Style
  readonly faint: Style
  readonly heading: Style
  readonly accent: Style
  readonly user: Style
  readonly agent: Style
  readonly selected: Style
  readonly focusBorder: Style
  readonly border: Style
  readonly inlineCode: Style
  readonly codeBlock: Style
  readonly codeLabel: Style
  readonly ok: Style
  readonly warn: Style
  readonly error: Style
  readonly card: Style
  readonly statusBar: Style
  readonly statusKey: Style
  readonly overlay: Style
  readonly badge: Style
  /** The person's message in the `column` frame: a full-width shaded row. */
  readonly promptRow: Style
  /** Cells between a panel's border and its content: the preset's spacing step 1 (8 px = 2 cells). */
  readonly contentPadding: number
}

export type ThemeRole = Exclude<keyof Theme, 'contentPadding'>

/**
 * Each look in the design system's vocabulary, read once by `themeFor`. The terminal has one accent, so both speaker
 * labels share `accent-ink`; the design system has no violet and no third text color beyond `fg-subtle`. Inline code
 * uses the web's own treatment (`bg-muted`, body text) instead of the terminal-only amber it had before.
 */
const colorRoles = {
  text: { color: 'fg' },
  muted: { color: 'fg-muted' },
  faint: { color: 'fg-subtle' },
  heading: { color: 'fg', fontWeight: 'semibold' },
  accent: { color: 'accent-ink' },
  user: { color: 'accent-ink', fontWeight: 'semibold' },
  agent: { color: 'accent-ink', fontWeight: 'semibold' },
  selected: { color: 'fg', backgroundColor: 'bg-muted', fontWeight: 'semibold' },
  focusBorder: { border: 'focus' },
  border: { border: 'border-strong' },
  inlineCode: { color: 'fg', backgroundColor: 'bg-muted' },
  codeBlock: { color: 'fg', backgroundColor: 'bg-code' },
  codeLabel: { color: 'fg-muted', backgroundColor: 'bg-code', fontStyle: 'italic' },
  ok: { color: 'success' },
  warn: { color: 'warning', fontWeight: 'semibold' },
  error: { color: 'danger', fontWeight: 'semibold' },
  card: { color: 'fg', backgroundColor: 'bg-raised' },
  statusBar: { color: 'fg-muted', backgroundColor: 'bg-sidebar' },
  statusKey: { color: 'fg', backgroundColor: 'bg-sidebar', fontWeight: 'semibold' },
  overlay: { color: 'fg', backgroundColor: 'bg-raised' },
  badge: { color: 'fg-inverse', backgroundColor: 'warning', fontWeight: 'semibold' },
  promptRow: { color: 'fg', backgroundColor: 'bg-muted' },
} satisfies Record<ThemeRole, DesignStyle>

/** The color theme at a scheme and terminal depth: the TUI paints `dark`, the web's default server scheme. */
export const themeFor = (options: DesignResolveOptions): Theme => {
  const paint = (role: ThemeRole): Style => resolveDesignStyle(colorRoles[role], options).style
  const border = (role: 'border' | 'focusBorder'): Style => resolveDesignStyle(colorRoles[role], options).border?.color ?? {}
  const padding = resolveDesignStyle({ padding: 1 }, options).padding.x
  return {
    text: paint('text'),
    muted: paint('muted'),
    faint: paint('faint'),
    heading: paint('heading'),
    accent: paint('accent'),
    user: paint('user'),
    agent: paint('agent'),
    selected: paint('selected'),
    focusBorder: border('focusBorder'),
    border: border('border'),
    inlineCode: paint('inlineCode'),
    codeBlock: paint('codeBlock'),
    codeLabel: paint('codeLabel'),
    ok: paint('ok'),
    warn: paint('warn'),
    error: paint('error'),
    card: paint('card'),
    statusBar: paint('statusBar'),
    statusKey: paint('statusKey'),
    overlay: paint('overlay'),
    badge: paint('badge'),
    promptRow: paint('promptRow'),
    contentPadding: padding,
  }
}

/** The default look (graphite and cobalt, dark) at truecolor, for tests and recordings. */
export const darkTheme = themeFor({ scheme: 'dark', depth: 'truecolor' })

/**
 * The theme without colors (`--color none`, `NO_COLOR`): selection and emphasis use inverse and bold, which every
 * terminal renders, so nothing depends on color to be readable.
 */
export const monoTheme: Theme = {
  text: {},
  muted: {},
  faint: { dim: true },
  heading: { bold: true },
  accent: { bold: true },
  user: { bold: true },
  agent: { bold: true },
  selected: { inverse: true },
  focusBorder: { bold: true },
  border: {},
  inlineCode: { bold: true },
  codeBlock: {},
  codeLabel: { italic: true },
  ok: {},
  warn: { bold: true },
  error: { bold: true },
  card: {},
  statusBar: { inverse: true },
  statusKey: { inverse: true, bold: true },
  overlay: {},
  badge: { inverse: true, bold: true },
  promptRow: {},
  contentPadding: 2,
}

const hexColor = /^#([0-9a-f]{6})$/iu

const parseHex = (value: string): Rgb | undefined => {
  const match = hexColor.exec(value)
  if (match?.[1] === undefined) return undefined
  const parsed = Number.parseInt(match[1], 16)
  return { r: (parsed >> 16) & 0xff, g: (parsed >> 8) & 0xff, b: parsed & 0xff }
}

const isRole = (theme: Theme, key: string): key is ThemeRole => key !== 'contentPadding' && key in theme

/**
 * `theme` with a look's `palette` laid over it: each named role takes that colour as its text colour, `promptRow` as its
 * background. A key that names no role, or a value that is not `#rrggbb`, changes nothing.
 */
export const withPalette = (theme: Theme, palette: Readonly<Record<string, string>> | undefined): Theme => {
  if (palette === undefined) return theme
  return Object.entries(palette).reduce<Theme>((next, [key, value]) => {
    const color = parseHex(value)
    if (color === undefined || !isRole(theme, key)) return next
    return { ...next, [key]: key === 'promptRow' ? { ...theme.promptRow, bg: color } : { ...theme[key], fg: color } }
  }, theme)
}
