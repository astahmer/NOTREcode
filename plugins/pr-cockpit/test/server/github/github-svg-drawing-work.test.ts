import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { imageMediaTypeOf } from '../../../src/server/github/github-image-bytes.ts'
import { isSvgQuickToDraw } from '../../../src/server/github/github-svg-drawing-work.ts'

const svg = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="400" height="400">${inside}</svg>`
const embedded = (source: string) => `data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}`
const image = (source: string) => svg(`<image width="14" height="14" href="${embedded(source)}"/>`)
const RECT = '<rect width="400" height="400"/>'
const LOGO = '<svg fill="white" role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>Logo</title><path d="M12 .3a12 12 0 0 0 0 24"/></svg>'

const logoDeclaring = (encoding: string) => image(`<?xml version="1.0" encoding=${encoding}?>${LOGO}`)

const levels = (depth: number, level: (nth: number) => string) => Array.from({ length: depth }, (_, nth) => level(nth)).join('')

const masksHiddenBy = (start: string, end: string) =>
  `<mask id="m0">${RECT}</mask>${levels(
    5,
    nth => `<mask id="m${nth + 1}">${`<rect a="${start}" mask="url(#m${nth})" b="${end}" width="9" height="9"/>`.repeat(8)}</mask>`,
  )}<rect a="${start}" mask="url(#m5)" b="${end}"/>`

const BLUR = '<filter id="f"><feGaussianBlur stdDeviation="9"/></filter>'

const blurredTexts = (times: number) => '<text fill="red" filter="url(#f)">passing</text>'.repeat(times)

const imageOf = (source: string) => `<image href="${embedded(source)}"/>`

const SHIELDS_BADGE_WITH_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="105" height="20" role="img" aria-label="build: passing">
<title>build: passing</title><filter id="blur"><feGaussianBlur stdDeviation="16"/></filter>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="105" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="54" height="20" fill="#555"/><rect x="54" width="51" height="20" fill="#4c1"/><rect width="105" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">
<image x="5" y="3" width="14" height="14" href="${embedded(LOGO)}"/>
<g transform="scale(.1)"><g aria-hidden="true" fill="#010101"><text x="365" y="150" fill-opacity=".8" filter="url(#blur)" textLength="270">build</text><text x="365" y="150" fill-opacity=".3" textLength="270">build</text></g><text x="365" y="140" textLength="270">build</text></g>
<g transform="scale(.1)"><g aria-hidden="true" fill="#010101"><text x="785" y="150" fill-opacity=".8" filter="url(#blur)" textLength="410">passing</text><text x="785" y="150" fill-opacity=".3" textLength="410">passing</text></g><text x="785" y="140" textLength="410">passing</text></g>
</g></svg>`

const SHIELDS_SOCIAL_STYLE = '<style>a:hover #llink{fill:url(#b);stroke:#ccc}a:hover #rlink{fill:#4183c4}</style>'

describe('isSvgQuickToDraw', () => {
  it('accepts a badge with a logo, shadows and a clip, and the styles badges use', () => {
    expect(isSvgQuickToDraw(SHIELDS_BADGE_WITH_LOGO)).toBe(true)
    expect(isSvgQuickToDraw(svg(SHIELDS_SOCIAL_STYLE + RECT))).toBe(true)
    expect(isSvgQuickToDraw(svg('<!-- drawn by hand --><path style="display: block;" d="M0 0h8"/>'))).toBe(true)
  })

  it.each([
    ['copies of copies', levels(6, nth => `<g id="u${nth + 1}">${`<use xlink:href="#u${nth}"/>`.repeat(10)}</g>`)],
    ['copies drawn in place and again', `${levels(8, () => '<g id="a">')}${RECT}${'</g><use href="#a"/>'.repeat(8)}`],
    ['masks in masks', levels(6, nth => `<mask id="m${nth + 1}">${`<rect width="9" height="9" mask="url(#m${nth})"/>`.repeat(10)}</mask>`)],
    ['a mask that holds another', `<mask id="a"><mask id="b"></mask>${RECT}<use href="#a"/></mask>`],
    ['a mask on each element', `<mask id="a">${RECT.repeat(20)}</mask>${'<path mask="url(#a)"/>'.repeat(20)}`],
    ['clips in clips', '<clipPath id="a" clip-path="url(#b)"/><clipPath id="b"><path clip-path="url(#a)"/></clipPath>'],
    ['a pattern', `<pattern id="p" width="1" height="1">${RECT}</pattern>`],
    ['a marker', `<marker id="k">${RECT}</marker>`],
    ['a filter that makes noise', '<filter id="f"><feTurbulence numOctaves="9"/></filter>'],
    ['blurs of blurs', `<filter id="f">${'<feGaussianBlur stdDeviation="100"/>'.repeat(7)}</filter>`],
    ['a blur on each element', `<filter id="f"><feGaussianBlur stdDeviation="9"/></filter>${'<text filter="url(#f)"/>'.repeat(20)}`],
    ['dashes', '<circle r="200" stroke="red" stroke-dasharray=".001"/>'],
    ['many elements', RECT.repeat(200)],
    ['much text', `<text font-size="300">${'@'.repeat(400)}</text>`],
    ['a long path', `<path d="M0 0${'h9v9'.repeat(12_000)}"/>`],
    ['a path of many tall edges', `<path fill-rule="evenodd" d="M0 0${' 7 0 93 999'.repeat(2000)}"/>`],
    ['a slanted path whose every number is a tall edge', `<path transform="matrix(.05 1 -.05 1 0 0)" d="M0 0${'H9V9'.repeat(700)}"/>`],
    ['a path of tall edges just past the limit', `<path d="M0 0${'L7 9'.repeat(1400)}"/>`],
    ['a path of many closings', `<path d="M9 9L99 400${'z'.repeat(9000)}"/>`],
    ['text of spaces that some fonts draw', `<text font-size="300">${'\u1680'.repeat(400)}</text>`],
    ['a blur named many times', `${BLUR}<text filter="${'url(#f) '.repeat(1000)}"/>`],
    ['a blur named twice', `${BLUR}<text filter="url(#f) url(#f)"/>`],
    ['a blur named after a comment', `${BLUR}<text filter="/**/url(#f)"/>`],
    ['a reference with another value after it', '<path fill="url(#a) red"/>'],
    ['a reference with another value after it in a style', '<path style="fill:url(#a) red"/>'],
    ['a reference in an attribute that ends like a known one', '<path data-fill="url(#a)"/>'],
    ['a reference in an attribute whose name holds a known one', '<path xfill="url(#a)"/>'],
    ['a reference in a property that ends like a known one', '<style>*{x-fill:url(#a)}</style>'],
    ['a reference to another file', '<path fill="url(a.svg#a)"/>'],
    ['an unknown element', '<x:y/>'],
    ['a mask set by a style sheet', `<mask id="a"/><style>*{mask:url(#a)}</style>`],
    ['a mask set by a style read past a comment', '<style><!-- -->*{mask:url(#a)}</style>'],
    ['a mask set through an escape', String.raw`<path mask="\75rl(#a)"/>`],
    ['a mask taken from the parent', '<g mask="url(#a)"><path mask="inherit"/></g>'],
    ['a style hidden in another attribute', `<g a=" style=" style="stroke-width:9;box-shadow:0 0 9px red"/>`],
    ['a filter function', '<path filter="blur(9px)"/>'],
    ['a style variable', '<path style="fill:var(--x)"/>'],
    ['an embedded picture', '<image href="data:image/png;base64,AAAA"/>'],
    ['an embedded address broken over lines', `<image href="data:image/svg+xml;base64,AAAA\nAAAA"/>`],
  ])('refuses %s', (_, inside) => {
    expect(isSvgQuickToDraw(svg(inside))).toBe(false)
  })

  it.each([
    ['fill', '<path fill="url(#a)"/>'],
    ['stroke', `<path stroke='url(#a)'/>`],
    ['filter', `${BLUR}<text filter = " url(#f) "/>`],
    ['mask', `<mask id="a">${RECT}</mask><path\nmask="url(#a)"/>`],
    ['clip-path', `<clipPath id="a">${RECT}</clipPath><path clip-path="url(#a)"/>`],
    ['fill in a style', '<path style="stroke:red; fill: url(#a)"/>'],
    ['stroke in a style sheet', '<style>path{stroke:url(#a);fill:url(#b)}</style>'],
  ])('accepts a reference in %s', (_, inside) => {
    expect(isSvgQuickToDraw(svg(inside))).toBe(true)
  })

  it.each([3, 4, 8])('refuses %i blurred texts', times => {
    expect(isSvgQuickToDraw(svg(BLUR + blurredTexts(times)))).toBe(false)
  })

  it('accepts two blurred texts, once', () => {
    expect(isSvgQuickToDraw(svg(BLUR + blurredTexts(2)))).toBe(true)
    expect(isSvgQuickToDraw(svg(`${BLUR}<g id="a">${blurredTexts(2)}</g><use href="#a"/>`))).toBe(false)
  })

  it.each([
    ['g', `<g filter="url(#f)">${RECT}</g>`],
    ['rect', '<rect filter="url(#f)" width="9" height="9"/>'],
    ['image', `<image filter="url(#f)" href="${embedded(LOGO)}"/>`],
    ['use', `<g id="a">${RECT}</g><use filter="url(#f)" href="#a"/>`],
    ['a', `<a filter="url(#f)">${RECT}</a>`],
    ['tspan', '<text><tspan filter="url(#f)">passing</tspan></text>'],
    ['g beside a text that names a filter in another attribute', `<text data-a=" filter="/><g filter="url(#f)">${RECT}</g>`],
    ['g beside a text that quotes a whole filter', `<text data-a=' filter="url(#f)"'/><g filter="url(#f)">${RECT}</g>`],
  ])('refuses a filter on %s, embedded or not', (_, inside) => {
    expect(isSvgQuickToDraw(svg(BLUR + inside))).toBe(false)
    expect(isSvgQuickToDraw(svg(inside))).toBe(false)
    expect(isSvgQuickToDraw(image(svg(BLUR + inside)))).toBe(false)
  })

  it('counts the blurs of an embedded SVG with those of the one that holds it', () => {
    const oneBlur = imageOf(svg(BLUR + blurredTexts(1)))
    const twoBlurs = imageOf(svg(BLUR + blurredTexts(2)))
    expect(isSvgQuickToDraw(svg(BLUR + blurredTexts(1) + oneBlur))).toBe(true)
    expect(isSvgQuickToDraw(svg(BLUR + blurredTexts(2) + oneBlur))).toBe(false)
    expect(isSvgQuickToDraw(svg(BLUR + blurredTexts(1) + twoBlurs))).toBe(false)
    expect(isSvgQuickToDraw(svg(oneBlur.repeat(3)))).toBe(false)
    expect(isSvgQuickToDraw(svg(`<g id="a">${twoBlurs}</g><use href="#a"/>`))).toBe(false)
  })

  it('reads an embedded SVG only in the encoding it is read in', () => {
    expect(isSvgQuickToDraw(logoDeclaring('"UTF-8"'))).toBe(true)
    expect(isSvgQuickToDraw(logoDeclaring(' "iso-2022-jp"'))).toBe(false)
    expect(isSvgQuickToDraw(logoDeclaring("'gb18030'"))).toBe(false)
  })

  it('counts a mask between character numbers that spell a comment', () => {
    for (const [start, end] of [
      ['&#60;!--', '--&#62;'],
      ['&#x3C;!--', '--&#x3e;'],
      ['&#0060;!--', '-->'],
    ] as const) {
      expect(imageMediaTypeOf(new TextEncoder().encode(svg(masksHiddenBy(start, end)))), start).toBeNull()
      expect(imageMediaTypeOf(new TextEncoder().encode(image(svg(masksHiddenBy(start, end))))), `${start} embedded`).toBeNull()
    }
  })

  it('counts the text between character numbers that spell a title', () => {
    const text = `<text font-size="300">&#60;title&#62;${'@'.repeat(400)}&#60;/title&#62;</text>`
    expect(imageMediaTypeOf(new TextEncoder().encode(svg(text)))).toBeNull()
  })

  it('reads a style to its end past a quote written by its character number', () => {
    const styled = (style: string) => imageMediaTypeOf(new TextEncoder().encode(svg(`<path style="${style}"/>`)))
    expect(styled('font-family:&#34;x&#34;;fill:red')).toBe('image/svg+xml')
    expect(styled('font-family:&#34;x&#34;;box-shadow:0 0 9px red')).toBeNull()
    expect(styled('font-family:&#x22;x&#x22;;mask:none')).toBeNull()
    const singleQuoted = `<path style='font-family:&#39;x&#39;;box-shadow:0 0 9px red'/>`
    expect(imageMediaTypeOf(new TextEncoder().encode(svg(singleQuoted)))).toBeNull()
  })

  it('accepts a badge with an apostrophe written by its character number', () => {
    const badge = SHIELDS_BADGE_WITH_LOGO.replaceAll('passing', 'it&#39;s ok')
    expect(imageMediaTypeOf(new TextEncoder().encode(badge))).toBe('image/svg+xml')
  })

  it('counts an embedded SVG with the one that holds it', () => {
    expect(isSvgQuickToDraw(image(LOGO))).toBe(true)
    expect(isSvgQuickToDraw(image(svg(RECT.repeat(200))))).toBe(false)
    expect(isSvgQuickToDraw(svg(`<image href="${embedded(svg(RECT.repeat(60)))}"/>`.repeat(3)))).toBe(false)
    expect(isSvgQuickToDraw(image(image(LOGO)))).toBe(false)
    expect(isSvgQuickToDraw(image('<svg><path stroke-&#100;asharray="1"/></svg>'))).toBe(false)
  })
})
