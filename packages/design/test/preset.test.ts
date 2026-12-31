import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { FileSystem } from 'effect/FileSystem'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { createStylesheet } from 'yumcss/css/create-stylesheet'
import { css } from '../src/css.ts'
import { notrecodePreset, semanticColors, themeNames, type ThemeName } from '../src/preset.ts'
import { selectionColors, selectionFloor, selectionCeiling } from '../src/tokens.ts'

type Scheme = 'light' | 'dark'

const channels = (hex: string): [number, number, number] => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (match === null) throw new Error(`${hex} is not an opaque #rrggbb color; give the pair a composited value`)
  return [Number.parseInt(match[1] ?? '0', 16), Number.parseInt(match[2] ?? '0', 16), Number.parseInt(match[3] ?? '0', 16)]
}

const luminance = (hex: string) => {
  const [r, g, b] = channels(hex).map(value => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0)
}

const contrast = (foreground: string, background: string) => {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05)
}

const color = (scheme: Scheme, name: string, theme: ThemeName = 'default') => {
  const painted: Readonly<Record<string, string>> = semanticColors.themes[theme][scheme]
  const value = painted[name]
  if (value === undefined) throw new Error(`no semantic color ${name}`)
  return value
}

interface Rgba {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly alpha: number
}

/**
 * A token value as its channels. The semantic table paints opaque hex for every color a border, a field edge or a
 * control fill uses; `bg-active` is the one translucent value these checks composite, and it carries its alpha.
 */
const rgba = (value: string): Rgba => {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex !== null) {
    const [r, g, b] = channels(value)
    return { r, g, b, alpha: 1 }
  }
  const fn = /^rgb\(\s*(\d+)\s*[\s,]\s*(\d+)\s*[\s,]\s*(\d+)\s*(?:\/\s*([\d.]+)\s*)?\)$/i.exec(value)
  if (fn === null) throw new Error(`${value} is neither #rrggbb nor rgb(r g b / a)`)
  return { r: Number(fn[1]), g: Number(fn[2]), b: Number(fn[3]), alpha: fn[4] === undefined ? 1 : Number(fn[4]) }
}

const hexOf = (rgb: Rgba) => `#${[rgb.r, rgb.g, rgb.b].map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('')}`

/** A translucent wash painted over an opaque surface, which is what the browser shows a reader selecting a row. */
const over = (wash: string, surface: string): string => {
  const top = rgba(wash)
  const bottom = rgba(surface)
  if (bottom.alpha !== 1) throw new Error(`${surface} must be opaque to composite onto`)
  return hexOf({
    r: top.alpha * top.r + (1 - top.alpha) * bottom.r,
    g: top.alpha * top.g + (1 - top.alpha) * bottom.g,
    b: top.alpha * top.b + (1 - top.alpha) * bottom.b,
    alpha: 1,
  })
}

const surfaces = ['bg', 'bg-sidebar', 'bg-raised', 'bg-muted', 'bg-code']
/** Text roles and the surfaces DESIGN.md puts them on. */
const pairs: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['fg', surfaces],
  ['fg-muted', surfaces],
  ['fg-subtle', surfaces],
  ['accent-ink', ['bg', 'bg-raised', 'accent-subtle']],
  ['success-ink', ['bg', 'bg-raised', 'success-subtle']],
  ['warning-ink', ['bg', 'bg-raised', 'warning-subtle']],
  ['danger-ink', ['bg', 'bg-raised', 'danger-subtle']],
  ['fg-inverse', ['bg-inverse']],
  ['accent-fg', ['accent']],
  ['attention-fg', ['attention']],
]

describe('@notrecode/design preset', () => {
  const variants = themeNames.flatMap(theme => (['light', 'dark'] as const).map(scheme => ({ theme, scheme })))

  it('every text role reaches 4.5:1 on each surface it sits on, in every theme, light and dark', () => {
    const low = variants.flatMap(({ theme, scheme }) =>
      pairs.flatMap(([text, backgrounds]) =>
        backgrounds.flatMap(background => {
          const ratio = contrast(color(scheme, text, theme), color(scheme, background, theme))
          return ratio >= 4.5 ? [] : [`${theme} ${scheme} ${text} on ${background}: ${ratio.toFixed(2)}`]
        }),
      ),
    )
    expect(low).toEqual([])
  })

  // Council r4: the palette marks the typed word in accent-ink over the selected row's wash (bg-active over bg-raised)
  // and over a row's tinted plate; the mark must clear 4.5:1 there too, in every theme, light and dark.
  it('accent-ink clears 4.5:1 over a selected row’s wash, as the palette’s match mark draws it', () => {
    const low = variants.flatMap(({ theme, scheme }) => {
      const raised = color(scheme, 'bg-raised', theme)
      const selected = over(color(scheme, 'bg-active', theme), raised)
      const ratio = contrast(color(scheme, 'accent-ink', theme), selected)
      return ratio >= 4.5 ? [] : [`${theme} ${scheme} accent-ink on a selected row: ${ratio.toFixed(2)}`]
    })
    expect(low).toEqual([])
  })

  it('the high-contrast theme keeps 7:1 for body and muted text (WCAG 1.4.6)', () => {
    const low = (['light', 'dark'] as const).flatMap(scheme =>
      ['fg', 'fg-muted', 'fg-subtle'].flatMap(text =>
        surfaces.flatMap(background => {
          const ratio = contrast(color(scheme, text, 'contrast'), color(scheme, background, 'contrast'))
          return ratio >= 7 ? [] : [`${scheme} ${text} on ${background}: ${ratio.toFixed(2)}`]
        }),
      ),
    )
    expect(low).toEqual([])
  })

  it('the focus ring reaches 3:1 against every surface (WCAG 1.4.11), in every theme', () => {
    const low = variants.flatMap(({ theme, scheme }) =>
      surfaces.flatMap(background => {
        const ratio = contrast(color(scheme, 'focus', theme), color(scheme, background, theme))
        return ratio >= 3 ? [] : [`${theme} ${scheme} focus on ${background}: ${ratio.toFixed(2)}`]
      }),
    )
    expect(low).toEqual([])
  })

  it('paints a field edge, a selection edge and an on-control pair in every theme, light and dark', () => {
    const missing = variants.flatMap(({ theme, scheme }) =>
      ['field-edge', 'selected-edge', 'control-on', 'control-on-fg'].flatMap(name =>
        /^#[0-9a-f]{6}$/iu.test(color(scheme, name, theme)) ? [] : [`${theme} ${scheme} ${name}`],
      ),
    )
    expect(missing).toEqual([])
  })

  it('the field and selection edges reach 3:1 against what they outline (WCAG 1.4.11)', () => {
    // A field edge outlines the surface it sits on; a selected edge outlines the wash `bg-active` paints on it.
    const low = variants.flatMap(({ theme, scheme }) =>
      surfaces.flatMap(surface => {
        const wash = over(color(scheme, 'bg-active', theme), color(scheme, surface, theme))
        return (
          [
            ['field-edge', color(scheme, surface, theme)],
            ['selected-edge', wash],
          ] as const
        ).flatMap(([edge, background]) => {
          const ratio = contrast(color(scheme, edge, theme), background)
          return ratio >= 3 ? [] : [`${theme} ${scheme} ${edge} on ${surface}: ${ratio.toFixed(2)}`]
        })
      }),
    )
    expect(low).toEqual([])
  })

  // Issue #40: the selection painted `accent-subtle`, a 12 % wash at 1.0:1 on the composer and the messages, so a
  // selected passage was invisible. Read back from the stylesheet the page loads, so the rule and the check agree.
  // On a light page a tint does it: the solid accent under white words read as harsh (owner, 2026-12-20). The contrast
  // theme keeps its solid pair, which is what it is for.
  it('selected text stands off every surface it sits on, never harshly on a light page, and keeps its text at 4.5:1, in every theme', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ color: 'fg' })])
    const rule = /^::selection\{background-color:var\(--notre-color-([a-z-]+)\);color:var\(--notre-color-([a-z-]+)\)\}$/mu.exec(sheet)
    const [, wash = '', ink = ''] = rule ?? []
    expect(wash).not.toBe('')
    const low = variants.flatMap(({ theme, scheme }) => {
      const selected = color(scheme, wash, theme)
      const text = contrast(color(scheme, ink, theme), selected)
      return [
        ...surfaces.flatMap(surface => {
          const ratio = contrast(selected, color(scheme, surface, theme))
          const harsh = scheme === 'light' && theme !== 'contrast' && ratio > selectionCeiling
          return ratio >= selectionFloor[scheme] && !harsh ? [] : [`${theme} ${scheme} ${wash} on ${surface}: ${ratio.toFixed(2)}`]
        }),
        ...(text >= 4.5 ? [] : [`${theme} ${scheme} ${ink} on ${wash}: ${text.toFixed(2)}`]),
      ]
    })
    expect(low).toEqual([])
    // The page's rule and the pair contributed themes are checked against (plugins/themes catalog.test.ts) agree.
    expect({ background: wash, text: ink }).toEqual(selectionColors)
  })

  it('the message a jump lands on is framed at 3:1 with a bar at its side, in every theme', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ color: 'fg' })])
    const rule = /^\[data-landed\]\{([^}]*)\}$/mu.exec(sheet)?.[1] ?? ''
    expect(rule).toContain('outline-color:var(--notre-color-accent)')
    expect(rule).toContain('box-shadow:var(--notre-elevation-landed)')
    expect(sheet).toMatch(/--notre-shadow-landed: ?-4px 0 0 0 var\(--notre-color-accent\)/u)
    const low = variants.flatMap(({ theme, scheme }) =>
      surfaces.flatMap(surface => {
        const ratio = contrast(color(scheme, 'accent', theme), color(scheme, surface, theme))
        return ratio >= 3 ? [] : [`${theme} ${scheme} accent on ${surface}: ${ratio.toFixed(2)}`]
      }),
    )
    expect(low).toEqual([])
  })

  it('a control turned on keeps its label at 4.5:1, in every theme', () => {
    const low = variants.flatMap(({ theme, scheme }) => {
      const ratio = contrast(color(scheme, 'control-on-fg', theme), color(scheme, 'control-on', theme))
      return ratio >= 4.5 ? [] : [`${theme} ${scheme} control-on-fg on control-on: ${ratio.toFixed(2)}`]
    })
    expect(low).toEqual([])
  })

  it('a palette row’s glyph reaches 4.5:1 on its own plate, per object kind, in every theme and scheme', () => {
    // Council 2026-12-14 (round 2): the plate is the only place an object kind carries colour, so its glyph must read
    // there — 3:1 was too little once a 1 px stroke is antialiased. The values are the real table, not the doc.
    const kinds = ['thread', 'message', 'backlog', 'file']
    const low = variants.flatMap(({ theme, scheme }) =>
      kinds.flatMap(kind => {
        const ratio = contrast(color(scheme, `kind-${kind}`, theme), color(scheme, `kind-${kind}-subtle`, theme))
        return ratio >= 4.5 ? [] : [`${theme} ${scheme} kind-${kind} on kind-${kind}-subtle: ${ratio.toFixed(2)}`]
      }),
    )
    expect(low).toEqual([])
  })

  it('every palette plate lifts a step above the panel it sits in, so a neutral row does not read as a white blob', () => {
    // Council 2026-12-14: the plate is a panel-shaped chip 28 px square: under 1.15:1 it disappeared into a light dialog.
    const kinds = ['thread', 'message', 'backlog', 'file']
    const flat = variants.flatMap(({ theme, scheme }) =>
      kinds.flatMap(kind => {
        const ratio = contrast(color(scheme, `kind-${kind}-subtle`, theme), color(scheme, 'bg-raised', theme))
        return ratio >= 1.15 ? [] : [`${theme} ${scheme} kind-${kind}-subtle on bg-raised: ${ratio.toFixed(2)}`]
      }),
    )
    expect(flat).toEqual([])
  })

  it('the pane conditions ask a container for its inline size, never the viewport', () => {
    /** Each pane role and the inline size it breaks at, from the design contract's narrow pane. */
    const thresholds = [
      ['paneNarrow', 28],
      ['paneCompact', 42],
      ['paneTable', 52],
      ['paneTight', 22],
    ] as const
    const generated = (name: (typeof thresholds)[number][0]) =>
      createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ [name]: { padding: '8px' } })])
    const wrong = thresholds.flatMap(([name, rem]) => {
      const atRule = notrecodePreset.conditions[name]
      const query = /^@container \(inline-size < ([\d.]+)rem\)$/u.exec(atRule)
      if (query === null) return [`${name} is ${atRule}, not an inline-size container query`]
      const found: Array<string> = []
      if (Number(query[1]) !== rem) found.push(`${name} breaks at ${query[1]}rem, not ${rem}rem`)
      // A viewport query on a pane is the bug this role exists to stop: a 1280 px window still holds an 360 px pane.
      if (!generated(name).includes(atRule)) found.push(`${name} does not compile to ${atRule}`)
      return found
    })
    expect(wrong).toEqual([])
  })

  // Owner round 40 ("maybe a better font?") and 2026-12-11 ("that border radius really looks cheap"): the flat
  // scale and DSH’s self-hosted Geist pair, read back from the stylesheet a page loads.
  it('keeps the controls on the flat scale: 4 px controls, 6 px at most, Geist first, one checkbox for every view', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ borderRadius: 'md' })])
    const variable = (name: string) => new RegExp(`--${name}:\\s*([^;}]+)`, 'u').exec(sheet)?.[1]?.trim()
    expect(['xs', 'sm', 'md', 'lg', 'xl'].map(step => variable(`notre-radius-${step}`))).toEqual(['2px', '3px', '4px', '6px', '6px'])
    expect(variable('notre-font-sans')).toMatch(/^Geist, /u)
    expect(variable('notre-font-sans')).not.toContain('Inter')
    expect(variable('notre-font-mono')).toMatch(/^'Geist Mono', /u)
    // A platform control would draw its own 13.33 px face and a native box: the globals give both the kit's.
    expect(sheet).toMatch(/:where\(button, input, select, textarea\)\{[^}]*font-family:inherit/u)
    expect(sheet).toMatch(/:where\(input\[type="checkbox"\]\)\{[^}]*appearance:none/u)
    expect(sheet).toMatch(/:where\(input\[type="checkbox"\]\)\{[^}]*border-radius:var\(--notre-radius-sm\)/u)
  })

  // `:root:has(#phone-nav) :popover-open::backdrop` made a browser restyle the whole page for each node put anywhere:
  // a jump in a long thread took over a second. A global rule that needs to know what the page shows keys on an
  // attribute the shell writes on `<html>`.
  it('asks nothing of the whole document in a global rule: no :has() on the page itself', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([])
    expect(sheet).toMatch(/:root\[data-phone-nav\] :popover-open[^{]*::backdrop\{[^}]*blur\(6px\)/u)
    expect(sheet).not.toMatch(/(?::root|html|body)[^\s{},]*:has\(/u)
  })

  // codex-ask16: a transcript record's `borderInlineStartColor: 'border-strong'` painted the text's own ink.
  it('a logical border side takes a colour token, as a physical one does', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([
      css.raw({ borderInlineStartColor: 'border-strong', borderInlineEndColor: 'border', borderBlockStartColor: 'accent', borderBlockEndColor: 'danger' }),
    ])
    expect(sheet).toMatch(/border-inline-start-color:var\(--notre-color-border-strong\)/u)
    expect(sheet).toMatch(/border-inline-end-color:var\(--notre-color-border\)/u)
    expect(sheet).toMatch(/border-block-start-color:var\(--notre-color-accent\)/u)
    expect(sheet).toMatch(/border-block-end-color:var\(--notre-color-danger\)/u)
  })

  it('the logical border shorthands and the underline take a colour token', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([
      css.raw({ borderInlineColor: 'border', borderBlockColor: 'border-strong', textDecorationColor: 'accent' }),
    ])
    expect(sheet).toMatch(/border-inline-color:var\(--notre-color-border\)/u)
    expect(sheet).toMatch(/border-block-color:var\(--notre-color-border-strong\)/u)
    expect(sheet).toMatch(/text-decoration-color:var\(--notre-color-accent\)/u)
  })

  // csserr01: `marginInlineStart: 1.75` type-checked and then failed the stylesheet build ("requires an explicit CSS unit").
  it('a logical padding or margin side takes a spacing step, as a physical one does, and keeps a raw length', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([
      css.raw({
        paddingInlineStart: 0.5,
        paddingInlineEnd: 1,
        paddingBlockStart: 0.25,
        paddingBlockEnd: 1.5,
        marginInlineStart: 1.75,
        marginInlineEnd: '6px',
        marginBlockStart: 0.75,
        marginBlockEnd: 'auto',
      }),
    ])
    expect(sheet).toMatch(/padding-inline-start:var\(--notre-space-0-5\)/u)
    expect(sheet).toMatch(/padding-inline-end:var\(--notre-space-1\)/u)
    expect(sheet).toMatch(/padding-block-start:var\(--notre-space-0-25\)/u)
    expect(sheet).toMatch(/padding-block-end:var\(--notre-space-1-5\)/u)
    expect(sheet).toMatch(/margin-inline-start:var\(--notre-space-1-75\)/u)
    expect(sheet).toMatch(/margin-inline-end:6px/u)
    expect(sheet).toMatch(/margin-block-start:var\(--notre-space-0-75\)/u)
    expect(sheet).toMatch(/margin-block-end:auto/u)
  })

  it('individual corner border-radius longhands resolve radii tokens', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([
      css.raw({ borderTopLeftRadius: 'lg', borderTopRightRadius: 'sm', borderBottomLeftRadius: 'md', borderBottomRightRadius: 'xs' }),
    ])
    expect(sheet).toMatch(/border-top-left-radius:var\(--notre-radius-lg\)/u)
    expect(sheet).toMatch(/border-top-right-radius:var\(--notre-radius-sm\)/u)
    expect(sheet).toMatch(/border-bottom-left-radius:var\(--notre-radius-md\)/u)
    expect(sheet).toMatch(/border-bottom-right-radius:var\(--notre-radius-xs\)/u)
  })

  // Lead decision 2026-12-06 (councils: "scale 0.98 is invisible"): a press shifts the control's fill, as Linear's,
  // Raycast's and macOS's buttons do, over whatever fill the variant already paints.
  it('a pressed control shifts its fill, never its scale', () => {
    const sheet = createStylesheet(notrecodePreset, { tokenVariableNames: 'authored' }).generate([css.raw({ color: 'fg' })])
    const pressRules = [...sheet.matchAll(/([^{}]*:active[^{}]*)\{([^}]*)\}/gu)].map(match => ({ selector: match[1] ?? '', body: match[2] ?? '' }))
    const buttonPress = pressRules.find(rule => rule.selector.includes('button'))
    expect(buttonPress?.body).toMatch(/background-image:linear-gradient\(var\(--notre-color-bg-active\), var\(--notre-color-bg-active\)\)/u)
    // Strong enough to read on a phone, where the press is the only feedback (visual council: one wash read 3/10).
    expect(buttonPress?.body.match(/linear-gradient/gu)?.length).toBe(2)
    expect(pressRules.filter(rule => rule.body.includes('scale('))).toEqual([])
    // At a class's weight, so a filled variant's own pressed fill wins over the wash.
    expect(buttonPress?.selector.trim().startsWith(':where(')).toBe(true)
  })

  it.effect('apps/web/DESIGN.md names the colors the preset paints', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const design = yield* fs.readFileString(new URL('../../../apps/web/DESIGN.md', import.meta.url).pathname)
      const section = design.slice(design.indexOf('## Color'), design.indexOf('## Radius'))
      const mismatches: Array<string> = []
      let checked = 0
      for (const line of section.split('\n')) {
        const cells = line.split('|').map(cell => cell.trim())
        const [, names = '', light = '', dark = ''] = cells
        const tokens = [...names.matchAll(/`([a-z-]+)`/g)].map(match => match[1] ?? '')
        const lights = light.split('/').map(value => value.trim())
        const darks = dark.split('/').map(value => value.trim())
        if (tokens.length === 0 || tokens.length !== lights.length || tokens.length !== darks.length) continue
        tokens.forEach((token, index) => {
          for (const [scheme, documented] of [
            ['light', lights[index] ?? ''],
            ['dark', darks[index] ?? ''],
          ] as const) {
            if (!/^#[0-9a-f]{3,6}$/i.test(documented)) continue
            checked++
            const painted = color(scheme, token)
            const expanded = documented.length === 4 ? `#${Array.from(documented.slice(1), c => c + c).join('')}` : documented
            if (painted?.toLowerCase() !== expanded.toLowerCase()) mismatches.push(`${scheme} ${token}: DESIGN.md ${documented}, preset ${painted}`)
          }
        })
      }
      expect(mismatches).toEqual([])
      // The table was read: a reformatted table that matches nothing must not pass silently.
      expect(checked).toBeGreaterThan(20)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
