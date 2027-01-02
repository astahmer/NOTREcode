import { describe, expect, it } from '@effect/vitest'
import { semanticColors } from '../src/tokens.ts'
import { ThemeColors, type ThemeRoles } from '../src/theme.ts'

/** dshfiles' warm stone, as its generator paints it: the roles notrecode's own default came from. */
const warmStone = {
  light: {
    bg: '#fefcfa',
    panel: '#f4f2f0',
    raised: '#ebe9e7',
    selected: '#e4e2e0',
    line: '#dedcda',
    border: '#d6d4d2',
    borderStrong: '#c3c1bf',
    strong: '#9e9c9a',
    faint: '#6a6967',
    muted: '#646362',
    text: '#1b1a19',
    accent: '#3b5bd4',
    onAccent: '#fefcfa',
    success: '#00792f',
    warning: '#805400',
    danger: '#a83634',
    info: '#0068a8',
  },
  dark: {
    bg: '#15120f',
    panel: '#1b1815',
    raised: '#23201d',
    selected: '#292623',
    line: '#2f2c29',
    border: '#393633',
    borderStrong: '#4a4744',
    strong: '#6c6966',
    faint: '#94928f',
    muted: '#a7a4a1',
    text: '#eae7e4',
    accent: '#839ffc',
    onAccent: '#15120f',
    success: '#65c67d',
    warning: '#dca331',
    danger: '#fa8880',
    info: '#6ab6f0',
  },
} satisfies Record<'light' | 'dark', ThemeRoles>

/** A theme whose text roles sit under AA on purpose (Alucard's red and yellow do): the fit has to lift them. */
const faint: ThemeRoles = { ...warmStone.light, faint: '#a9a7a5', muted: '#999795', warning: '#c99a2e', danger: '#e0716d', accent: '#8ea2ee' }

describe('@notrecode/design theme', () => {
  it('maps the dshfiles roles onto the semantic colors the preset paints for its default', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const painted = ThemeColors.semantic({ scheme, roles: warmStone[scheme] })
      for (const name of [
        'bg',
        'bg-sidebar',
        'bg-code',
        'border',
        'border-strong',
        'fg',
        'fg-muted',
        'fg-subtle',
        'accent',
        'success',
        'warning',
        'danger',
      ] as const)
        expect(`${scheme} ${name} ${painted[name]}`).toBe(
          `${scheme} ${name} ${semanticColors[scheme][name === 'bg-sidebar' && scheme === 'dark' ? 'bg-code' : name]}`,
        )
    }
  })

  it('fits every text role to 4.5:1 on the surfaces it sits on, the focus ring and field edge to 3:1', () => {
    const low = ThemeColors.contrastReport('light', ThemeColors.semantic({ scheme: 'light', roles: faint }))
    expect(low).toEqual([])
  })

  // Blind council 2026-12-06: the required `info` role was placed on no semantic color, so it painted nothing.
  it('paints the info role as the info trio: its fill, a wash and an ink fitted to the page', () => {
    const painted = ThemeColors.semantic({ scheme: 'light', roles: { ...warmStone.light, info: '#0a6a82' } })
    expect(painted.info).toBe('#0a6a82')
    expect(painted['info-subtle']).not.toBe(painted.bg)
    expect(ThemeColors.contrastReport('light', painted).filter(pair => pair.startsWith('info-ink'))).toEqual([])
    expect(ThemeColors.css({ id: 'koi-pond', light: warmStone.light })).toContain('--notre-color-info:')
  })

  it('reports a pair under its target', () => {
    const painted = { ...ThemeColors.semantic({ scheme: 'light', roles: warmStone.light }), 'fg-muted': '#bbbbbb' }
    expect(ThemeColors.contrastReport('light', painted)[0]).toBe('fg-muted on bg 1.88:1')
  })

  it("writes one rule per scheme, keyed on the theme's id, with every semantic variable", () => {
    const css = ThemeColors.css({ id: 'koi-pond', light: warmStone.light, dark: warmStone.dark })
    expect(css).toContain(':root[data-theme="koi-pond"][data-scheme="light"]{')
    expect(css).toContain(':root[data-theme="koi-pond"][data-scheme="dark"]{')
    expect(css).toContain('--notre-color-bg:#fefcfa;')
    expect(css).toContain('--notre-color-bg-hover:rgb(27 26 25 / 0.06);')
  })

  it('a scheme the theme leaves out keeps the default palette there', () => {
    const css = ThemeColors.css({ id: 'night-reef', dark: warmStone.dark })
    expect(css).not.toContain('[data-scheme="light"]')
  })

  it('refuses an id that would break out of the selector', () => {
    expect(() => ThemeColors.css({ id: 'x"]{}*{', dark: warmStone.dark })).toThrow()
  })

  it("gives a theme's radii and type to the design tokens in both schemes, and only the ones it names", () => {
    const css = ThemeColors.css({
      id: 'round-ink',
      dark: warmStone.dark,
      shape: { radii: { lg: '8px', xl: '16px' }, fonts: { sans: 'system-ui, sans-serif' }, fontSizes: { sm: '14px' } },
    })
    expect(css).toContain(
      ':root[data-theme="round-ink"]{--notre-radius-lg:8px;--notre-radius-xl:16px;--notre-font-sans:system-ui, sans-serif;--notre-text-sm:14px;}',
    )
    expect(css).not.toContain('--notre-radius-md')
    expect(ThemeColors.css({ id: 'flat-ink', dark: warmStone.dark })).not.toContain('--notre-radius')
  })

  it('refuses a shape value that would close its declaration', () => {
    expect(() => ThemeColors.css({ id: 'x', dark: warmStone.dark, shape: { radii: { lg: '8px;}*{color:red' } } })).toThrow()
  })
})
