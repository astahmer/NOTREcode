/**
 * A contributed theme's colors, as the semantic colors the preset publishes. A theme gives dshfiles' seventeen roles
 * per scheme (`plugin-ui/src/theme/theme-definition.ts`, so a dshfiles saved theme ports as is); this module places
 * them on NOTREcode's semantic names, derives the washes, and fits every text role to WCAG AA on the surfaces DESIGN.md
 * puts it on (4.5:1 for text, 3:1 for the focus ring and field and selection edges), moving only its OKLCH lightness; selected
 * text follows `selectionFloor`.
 * A theme's fills keep their exact colors. Plain data and math, no CSS tooling: the page paints the result as
 * `--notre-color-*` overrides under `:root[data-theme="<id>"][data-scheme="<scheme>"]`, which out-rank the preset's own.
 */

import { selectionFloor } from './tokens.ts'

const themeRoleNames = [
  'bg',
  'panel',
  'raised',
  'selected',
  'line',
  'border',
  'borderStrong',
  'strong',
  'faint',
  'muted',
  'text',
  'accent',
  'onAccent',
  'success',
  'warning',
  'danger',
  'info',
] as const
type ThemeRole = (typeof themeRoleNames)[number]
/** One scheme of a theme: an opaque `#rrggbb` per role. */
export type ThemeRoles = Readonly<Record<ThemeRole, string>>
type ThemeScheme = 'light' | 'dark'

/** The semantic colors a theme repaints; makers' marks, graph lanes and agent slots stay the same in every theme. */
const themedNames = [
  'bg',
  'bg-sidebar',
  'bg-raised',
  'bg-muted',
  'bg-code',
  'bg-hover',
  'bg-active',
  'bg-inverse',
  'border',
  'border-strong',
  'field-edge',
  'selected-edge',
  'control-on',
  'control-on-fg',
  'fg',
  'fg-muted',
  'fg-subtle',
  'fg-inverse',
  'backdrop',
  'accent',
  'accent-fg',
  'accent-subtle',
  'accent-ink',
  'success',
  'success-subtle',
  'success-ink',
  'warning',
  'warning-subtle',
  'warning-ink',
  'danger',
  'danger-subtle',
  'danger-ink',
  'info',
  'info-subtle',
  'info-ink',
  'focus',
  'selection',
  'selection-fg',
] as const
type ThemedColor = (typeof themedNames)[number]
type ThemePaint = Readonly<Record<ThemedColor, string>>

interface Rgb {
  readonly r: number
  readonly g: number
  readonly b: number
}
interface Oklab {
  readonly l: number
  readonly a: number
  readonly b: number
}

const hexPattern = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu
const idPattern = /^[a-z0-9][a-z0-9-]{0,47}$/u

const parse = (hex: string): Rgb => {
  const match = hexPattern.exec(hex)
  if (match === null) throw new Error(`${hex} is not an opaque #rrggbb color`)
  return { r: Number.parseInt(match[1] ?? '0', 16), g: Number.parseInt(match[2] ?? '0', 16), b: Number.parseInt(match[3] ?? '0', 16) }
}

const clampByte = (value: number) => Math.min(255, Math.max(0, Math.round(value)))
const format = (rgb: Rgb) => `#${[rgb.r, rgb.g, rgb.b].map(channel => clampByte(channel).toString(16).padStart(2, '0')).join('')}`

const toLinear = (channel: number) => {
  const c = channel / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const fromLinear = (value: number) => 255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * Math.max(0, value) ** (1 / 2.4) - 0.055)

/** OKLab (Björn Ottosson, https://bottosson.github.io/posts/oklab/). */
const toOklab = (hex: string): Oklab => {
  const rgb = parse(hex)
  const [r, g, b] = [toLinear(rgb.r), toLinear(rgb.g), toLinear(rgb.b)]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  }
}

const fromOklab = (lab: Oklab): string => {
  const l = (lab.l + 0.3963377774 * lab.a + 0.2158037573 * lab.b) ** 3
  const m = (lab.l - 0.1055613458 * lab.a - 0.0638541728 * lab.b) ** 3
  const s = (lab.l - 0.0894841775 * lab.a - 1.291485548 * lab.b) ** 3
  return format({
    r: fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  })
}

const luminance = (hex: string) => {
  const rgb = parse(hex)
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b)
}

/** WCAG 2 contrast ratio of two opaque colors. */
const contrast = (a: string, b: string) => {
  const [high = 0, low = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (high + 0.05) / (low + 0.05)
}

/** `top` at `alpha` over the opaque `bottom`, as the opaque color the browser shows. */
const over = (top: string, alpha: number, bottom: string): string => {
  const [a, b] = [parse(top), parse(bottom)]
  return format({ r: alpha * a.r + (1 - alpha) * b.r, g: alpha * a.g + (1 - alpha) * b.g, b: alpha * a.b + (1 - alpha) * b.b })
}

const translucent = (hex: string, alpha: number) => {
  const rgb = parse(hex)
  return `rgb(${rgb.r} ${rgb.g} ${rgb.b} / ${alpha})`
}

const lowest = (color: string, surfaces: ReadonlyArray<string>) => Math.min(...surfaces.map(surface => contrast(color, surface)))

/**
 * The color with its lightness moved the least that reaches `target` against every surface: darker on light surfaces,
 * lighter on dark ones. Hue and chroma stay (the sRGB clamp trims chroma at the ends of the range).
 */
const fit = (color: string, surfaces: ReadonlyArray<string>, target: number): string => {
  if (lowest(color, surfaces) >= target) return color
  const start = toOklab(color)
  const brightest = Math.max(...surfaces.map(luminance))
  const end = brightest > 0.18 ? 0 : 1
  const at = (t: number) => fromOklab({ l: start.l + t * (end - start.l), a: start.a * (1 - t), b: start.b * (1 - t) })
  let [low, high] = [0, 1]
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2
    if (lowest(at(middle), surfaces) >= target) high = middle
    else low = middle
  }
  return at(high)
}

/** The lightest mix of `color` over `base` that reaches `target` against every surface; `color` itself when none does. */
const tint = (color: string, base: string, surfaces: ReadonlyArray<string>, target: number): string => {
  let [low, high] = [0, 1]
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2
    if (lowest(over(color, middle, base), surfaces) >= target) high = middle
    else low = middle
  }
  return over(color, high, base)
}

/** The semantic colors a scheme of a theme paints. */
const semantic = (options: { readonly scheme: ThemeScheme; readonly roles: ThemeRoles }) => {
  const roles = options.roles
  const dark = options.scheme === 'dark'
  const bg = roles.bg
  const raised = dark ? roles.raised : roles.bg
  const muted = dark ? roles.selected : roles.raised
  const surfaces = [bg, roles.panel, raised, muted, roles.panel]
  const fg = fit(roles.text, surfaces, 4.5)
  const [hoverAlpha, activeAlpha] = dark ? [0.07, 0.1] : [0.06, 0.08]
  const washes = surfaces.map(surface => over(fg, activeAlpha, surface))
  const status = (name: 'accent' | 'success' | 'warning' | 'danger' | 'info') => {
    const subtle = over(roles[name], 0.12, bg)
    return { base: roles[name], subtle, ink: fit(roles[name], [bg, raised, subtle], 4.5) }
  }
  const [accent, success, warning, danger, info] = [status('accent'), status('success'), status('warning'), status('danger'), status('info')]
  const focus = fit(accent.base, surfaces, 3)
  const selection = dark ? focus : tint(focus, bg, surfaces, selectionFloor.light)
  return {
    bg,
    'bg-sidebar': roles.panel,
    'bg-raised': raised,
    'bg-muted': muted,
    'bg-code': roles.panel,
    'bg-hover': translucent(fg, hoverAlpha),
    'bg-active': translucent(fg, activeAlpha),
    'bg-inverse': fg,
    border: roles.line,
    'border-strong': roles.border,
    'field-edge': fit(roles.borderStrong, surfaces, 3),
    'selected-edge': fit(roles.strong, washes, 3),
    'control-on': fg,
    'control-on-fg': fit(bg, [fg], 4.5),
    fg,
    'fg-muted': fit(roles.muted, surfaces, 4.5),
    'fg-subtle': fit(roles.faint, surfaces, 4.5),
    'fg-inverse': fit(bg, [fg], 4.5),
    backdrop: dark ? 'rgb(0 0 0 / 0.4)' : translucent(fg, 0.18),
    accent: accent.base,
    'accent-fg': fit(roles.onAccent, [accent.base], 4.5),
    'accent-subtle': accent.subtle,
    'accent-ink': accent.ink,
    success: success.base,
    'success-subtle': success.subtle,
    'success-ink': success.ink,
    warning: warning.base,
    'warning-subtle': warning.subtle,
    'warning-ink': warning.ink,
    danger: danger.base,
    'danger-subtle': danger.subtle,
    'danger-ink': danger.ink,
    info: info.base,
    'info-subtle': info.subtle,
    'info-ink': info.ink,
    focus,
    // Selected text: a tint of the accent under the page's own ink on a light page, the accent under its label on a dark one.
    selection,
    'selection-fg': fit(dark ? roles.onAccent : fg, [selection], 4.5),
  } satisfies ThemePaint
}

const textSurfaces = ['bg', 'bg-sidebar', 'bg-raised', 'bg-muted', 'bg-code'] as const

/** Each pair DESIGN.md sets a floor for: text on the surfaces it sits on (4.5:1), rings and edges (3:1), selected text by scheme. */
const pairsOf = (scheme: ThemeScheme): ReadonlyArray<readonly [ThemedColor, ReadonlyArray<ThemedColor>, number]> => [
  ['fg', textSurfaces, 4.5],
  ['fg-muted', textSurfaces, 4.5],
  ['fg-subtle', textSurfaces, 4.5],
  ['accent-ink', ['bg', 'bg-raised', 'accent-subtle'], 4.5],
  ['success-ink', ['bg', 'bg-raised', 'success-subtle'], 4.5],
  ['warning-ink', ['bg', 'bg-raised', 'warning-subtle'], 4.5],
  ['danger-ink', ['bg', 'bg-raised', 'danger-subtle'], 4.5],
  ['info-ink', ['bg', 'bg-raised', 'info-subtle'], 4.5],
  ['fg-inverse', ['bg-inverse'], 4.5],
  ['accent-fg', ['accent'], 4.5],
  ['control-on-fg', ['control-on'], 4.5],
  ['focus', textSurfaces, 3],
  ['field-edge', textSurfaces, 3],
  ['selection', textSurfaces, selectionFloor[scheme]],
  ['selection-fg', ['selection'], 4.5],
]

/** The pairs of a painted scheme under their floor, as `<text> on <surface> <ratio>:1`; empty when all hold. */
const contrastReport = (scheme: ThemeScheme, paint: ThemePaint): ReadonlyArray<string> =>
  pairsOf(scheme).flatMap(([text, backgrounds, target]) =>
    backgrounds.flatMap(background => {
      const ratio = contrast(paint[text], paint[background])
      return ratio >= target ? [] : [`${text} on ${background} ${ratio.toFixed(2)}:1`]
    }),
  )

const rule = (id: string, scheme: ThemeScheme, roles: ThemeRoles) => {
  const paint = semantic({ scheme, roles })
  const declarations = themedNames.map(name => `--notre-color-${name}:${paint[name]};`).join('')
  return `:root[data-theme="${id}"][data-scheme="${scheme}"]{${declarations}color-scheme:${scheme};}`
}

/**
 * A theme's shape: the radii and type it gives the design tokens of the same names, in both schemes. The contract
 * (`ThemeShape` in `@notrecode/runtime-contracts`) has already refused a value that is not a plain length or font stack.
 */
interface ThemeShape {
  readonly radii?: Readonly<Partial<Record<'xs' | 'sm' | 'md' | 'lg' | 'xl', string>>> | undefined
  readonly fonts?: Readonly<Partial<Record<'sans' | 'mono', string>>> | undefined
  readonly fontSizes?: Readonly<Partial<Record<'xs' | 'sm' | 'md' | 'base', string>>> | undefined
}

/** A shape value that could leave its declaration: anything but a length or a family list. */
const shapeValue = /^[A-Za-z0-9 .,'"-]+$/u

const shapeRule = (id: string, shape: ThemeShape | undefined) => {
  if (shape === undefined) return ''
  const groups = [
    ['notre-radius', shape.radii],
    ['notre-font', shape.fonts],
    ['notre-text', shape.fontSizes],
  ] as const
  const declarations = groups
    .flatMap(([prefix, values]) =>
      Object.entries(values ?? {})
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([name, value]) => {
          if (!shapeValue.test(value)) throw new Error(`theme ${id} gives ${prefix}-${name} a value that is not a length or a font stack`)
          return `--${prefix}-${name}:${value};`
        }),
    )
    .join('')
  return declarations === '' ? '' : `:root[data-theme="${id}"]{${declarations}}`
}

/** The stylesheet that paints a theme: one rule per scheme it gives (a scheme it leaves out keeps the default), and its shape. */
const css = (theme: {
  readonly id: string
  readonly light?: ThemeRoles | undefined
  readonly dark?: ThemeRoles | undefined
  readonly shape?: ThemeShape | undefined
}): string => {
  if (!idPattern.test(theme.id)) throw new Error(`theme id ${theme.id} is not lowercase letters, digits and hyphens`)
  return [
    theme.light === undefined ? '' : rule(theme.id, 'light', theme.light),
    theme.dark === undefined ? '' : rule(theme.id, 'dark', theme.dark),
    shapeRule(theme.id, theme.shape),
  ]
    .filter(part => part !== '')
    .join('\n')
}

export class ThemeColors {
  static readonly roles = themeRoleNames
  static readonly names = themedNames
  static readonly semantic = semantic
  static readonly contrast = contrast
  static readonly contrastReport = contrastReport
  static readonly css = css
}
