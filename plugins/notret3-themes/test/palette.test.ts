import { describe, expect, it } from '@effect/vitest'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import chat from '../palettes/notret3-chat.json' with { type: 'json' }
import { loadPaletteThemes, PaletteDocument } from '../src/palette.ts'

describe('the palette document loader', () => {
  it('decodes a palette document, maps its t3code roles and passes syntax through', () => {
    const document = {
      name: 'Nightfall',
      appearance: 'dark',
      canvas: '#1a1b26',
      accent: '#7aa2f7',
      colors: {
        error: '#f7768e',
        warning: '#e0af68',
        terminalSelection: '#292e42',
      },
      syntax: { keyword: '#bb9af7', string: '#9ece6a' },
    }
    expect(Schema.decodeUnknownSync(PaletteDocument)(document)).toEqual(document)
    const [theme] = loadPaletteThemes({
      plugin: 'night',
      palettes: [['night-nightfall', document]],
      source: 'night palettes @ 1',
      license: 'MIT',
    })
    if (theme === undefined) throw new Error('the loader returned no theme')
    expect(theme.id).toBe('night-nightfall')
    expect(theme.title).toBe('Nightfall')
    expect(theme.light).toBeUndefined()
    expect(theme.dark?.colors.bg).toBe('#1a1b26')
    expect(theme.dark?.colors.accent).toBe('#7aa2f7')
    expect(theme.dark?.colors.danger).toBe('#f7768e')
    expect(theme.dark?.colors.warning).toBe('#e0af68')
    expect(theme.syntax).toEqual({ keyword: '#bb9af7', string: '#9ece6a' })
    const { provenance, ...entry } = theme
    expect(provenance).toEqual({ source: 'night palettes @ 1 (night-nightfall)', license: 'MIT' })
    expect(Schema.decodeUnknownSync(UiContribution)(entry)).toEqual(entry)
  })

  it('decodes every shipped palette file with the document schema', () => {
    expect(Schema.decodeUnknownSync(PaletteDocument)(chat).name).toBe('Chat')
  })

  it('refuses a colour that is not opaque #rrggbb', () => {
    expect(() =>
      Schema.decodeUnknownSync(PaletteDocument)({
        name: 'Broken',
        appearance: 'light',
        canvas: 'white',
        accent: '#ffffff',
        colors: {},
      }),
    ).toThrow()
  })
})
