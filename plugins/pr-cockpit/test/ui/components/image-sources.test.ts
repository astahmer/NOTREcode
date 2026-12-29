import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { shownWidthOf, svgCanvasSize } from '../../../src/ui/components/draw-pull-request-image.ts'
import { dependsOnScheme, firstAddressOfSrcset, imageAddressIn, schemeOfMedia } from '../../../src/ui/components/image-sources.ts'

const image = { sources: [{ scheme: 'dark' as const, address: 'dark.svg' }], address: 'light.svg' }

describe('imageAddressIn', () => {
  it('picks the source made for the theme, else the image itself', () => {
    expect(imageAddressIn('dark', image)).toBe('dark.svg')
    expect(imageAddressIn('light', image)).toBe('light.svg')
    expect(dependsOnScheme(image)).toBe(true)
  })

  it('picks the first source that applies, one for every theme included', () => {
    const both = { sources: [{ scheme: null, address: 'any.webp' }, ...image.sources], address: 'light.svg' }
    expect(imageAddressIn('dark', both)).toBe('any.webp')
    expect(dependsOnScheme(both)).toBe(false)
    expect(dependsOnScheme({ sources: [], address: 'light.svg' })).toBe(false)
  })
})

describe('schemeOfMedia', () => {
  it('reads the theme asked for, and leaves out any other question', () => {
    expect(schemeOfMedia('(prefers-color-scheme: dark)')).toBe('dark')
    expect(schemeOfMedia(' ( PREFERS-COLOR-SCHEME:light ) ')).toBe('light')
    expect(schemeOfMedia(undefined)).toBe('any')
    expect(schemeOfMedia('')).toBe('any')
    expect(schemeOfMedia('(max-width: 600px)')).toBe('unsupported')
    expect(schemeOfMedia('not (prefers-color-scheme: dark)')).toBe('unsupported')
  })
})

describe('firstAddressOfSrcset', () => {
  it('reads the first address, without its size', () => {
    expect(firstAddressOfSrcset(' https://example.com/a,b.png 1x, https://example.com/c.png 2x')).toBe('https://example.com/a,b.png')
    expect(firstAddressOfSrcset('https://example.com/a.png, https://example.com/c.png 2x')).toBe('https://example.com/a.png')
    expect(firstAddressOfSrcset('')).toBe('')
  })
})

describe('shownWidthOf', () => {
  it('keeps the width written, or gives the one a height written alone asks for', () => {
    const natural = { width: 200, height: 100 }
    expect(shownWidthOf({ width: '50%', height: '32' }, natural)).toBe('50%')
    expect(shownWidthOf({ width: null, height: '32' }, natural)).toBe('64')
    expect(shownWidthOf({ width: null, height: null }, natural)).toBeNull()
    expect(shownWidthOf({ width: null, height: 'auto' }, natural)).toBeNull()
  })
})

describe('svgCanvasSize', () => {
  it('draws at twice the width shown, never beyond what a page can hold', () => {
    expect(svgCanvasSize({ width: 100, height: 20 }, 100)).toEqual({ width: 200, height: 40 })
    expect(svgCanvasSize({ width: 16, height: 16 }, 160)).toEqual({ width: 320, height: 320 })
    const huge = svgCanvasSize({ width: 100_000, height: 100_000 }, 100_000)
    expect(huge.width * huge.height).toBeLessThanOrEqual(500_000)
    const long = svgCanvasSize({ width: 100_000, height: 1 }, 100_000)
    expect(long).toEqual({ width: 4096, height: 1 })
  })

  it('keeps a wide badge at twice its shown size, up to a width', () => {
    expect(svgCanvasSize({ width: 900, height: 20 }, 900)).toEqual({ width: 1800, height: 40 })
    expect(svgCanvasSize({ width: 4096, height: 20 }, 4096)).toEqual({ width: 4096, height: 20 })
  })

  it('draws a narrow and tall image on few lines, whatever the width asked for', () => {
    expect(svgCanvasSize({ width: 125, height: 4000 }, 125)).toEqual({ width: 25, height: 800 })
    expect(svgCanvasSize({ width: 125, height: 4000 }, 100_000)).toEqual({ width: 25, height: 800 })
  })
})
