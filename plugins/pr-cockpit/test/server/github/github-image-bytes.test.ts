import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePng, RASTER_IMAGES_OF_24_BY_16 } from '../../support/image-fixtures.ts'
import { imageMediaTypeOf } from '../../../src/server/github/github-image-bytes.ts'

const text = (source: string) => new TextEncoder().encode(source)
const svg = (inside: string, attributes = '') => text(`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"${attributes}>${inside}</svg>`)

const offsetAfter = (bytes: Uint8Array, marker: ReadonlyArray<number>) =>
  bytes.findIndex((_, at) => marker.every((byte, index) => bytes[at + index] === byte)) + marker.length

const withBytesAt = (bytes: Uint8Array, at: number, dimensions: ReadonlyArray<number>) => {
  const copy = new Uint8Array(bytes)
  copy.set(dimensions, at)
  return copy
}

const svgOfLength = (length: number) => text(`<svg>${' '.repeat(length - 11)}</svg>`)

const fastestRunMs = (run: () => void) => {
  let fastest = Infinity
  for (let attempt = 0; attempt < 5; attempt++) {
    const started = performance.now()
    run()
    fastest = Math.min(fastest, performance.now() - started)
    if (fastest < 200) {
      break
    }
  }
  return fastest
}

describe('imageMediaTypeOf', () => {
  it('tells each type shown by its bytes', () => {
    const { png, jpeg, gif, webp, losslessWebp, avif } = RASTER_IMAGES_OF_24_BY_16
    expect(imageMediaTypeOf(png)).toBe('image/png')
    expect(imageMediaTypeOf(jpeg)).toBe('image/jpeg')
    expect(imageMediaTypeOf(gif)).toBe('image/gif')
    expect(imageMediaTypeOf(webp)).toBe('image/webp')
    expect(imageMediaTypeOf(losslessWebp)).toBe('image/webp')
    expect(imageMediaTypeOf(avif)).toBe('image/avif')
    expect(imageMediaTypeOf(svg('<path d="M0 0h8v8z"/>'))).toBe('image/svg+xml')
    expect(imageMediaTypeOf(text('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- drawn -->\n<svg><title>a &amp; b &#169;</title></svg>'))).toBe(
      'image/svg+xml',
    )
  })

  it('refuses anything else, a page that holds an SVG included', () => {
    for (const other of ['', '<!DOCTYPE html><html><svg></svg></html>', '<html><svg></svg></html>', 'plain', '%PDF-1.7', '\0\0\0\u0014ftypmp42\0\0\0\0isom']) {
      expect(imageMediaTypeOf(text(other)), other).toBeNull()
    }
    expect(imageMediaTypeOf(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x3e, 0xff, 0xfe]))).toBeNull()
  })

  it('refuses an SVG with a script, in any case or namespace', () => {
    for (const script of ['<script>alert(1)</script>', '<SCRIPT/>', '<svg:script href="x"/>', '<script\nhref="x"/>', '<a href=" javascript:alert(1)"/>']) {
      expect(imageMediaTypeOf(svg(script)), script).toBeNull()
    }
  })

  it('refuses an SVG with an event handler, written or animated in', () => {
    expect(imageMediaTypeOf(svg('', ' onload="alert(1)"'))).toBeNull()
    for (const handler of ['<path onclick = "a()"/>', '<path d="M0 0"onfocus="a()"/>', '<path/onclick="a()"/>', '<set attributeName="onclick" to="a()"/>']) {
      expect(imageMediaTypeOf(svg(handler)), handler).toBeNull()
    }
  })

  it('refuses an SVG with a foreign object, a DOCTYPE, an entity or a stylesheet instruction', () => {
    expect(imageMediaTypeOf(svg('<foreignObject><p>x</p></foreignObject>'))).toBeNull()
    expect(imageMediaTypeOf(text('<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>'))).toBeNull()
    expect(imageMediaTypeOf(text('<!DOCTYPE svg><svg></svg>'))).toBeNull()
    expect(imageMediaTypeOf(svg('<text>&x;</text>'))).toBeNull()
    expect(imageMediaTypeOf(svg('<?xml-stylesheet href="x"?>'))).toBeNull()
    expect(imageMediaTypeOf(text('<?xml version="1.0" encoding="UTF-7"?><svg></svg>'))).toBeNull()
  })

  it('refuses an SVG that writes its script by character numbers, or breaks it over lines', () => {
    for (const active of [
      '<a href="&#106;avascript:alert(1)"/>',
      '<a href="&#x6A;avascript&#x3a;alert(1)"/>',
      '<a href="java&#9;script:alert(1)"/>',
      '<a href="java\nscript:alert(1)"/>',
      '<set attributeName="&#111;nclick" to="x"/>',
    ]) {
      expect(imageMediaTypeOf(svg(active)), active).toBeNull()
    }
  })

  it('refuses an SVG with HTML in it, by its namespace or by its elements', () => {
    for (const html of [
      '<h:iframe xmlns:h="http://www.w3.org/1999/xhtml" src="data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;"/>',
      '<h:p xmlns:h="http://www.w3.org/1999/xhtml"/>',
      '<h:p xmlns:h="http://www.w3.org/1999/&#120;html"/>',
      '<iframe src="x"/>',
      '<h:embed src="x"/>',
      '<object data="x"/>',
    ]) {
      expect(imageMediaTypeOf(svg(html)), html).toBeNull()
    }
  })

  it('takes a character number no character has as it is', () => {
    expect(imageMediaTypeOf(svg('<title>&#99999999;</title>'))).toBe('image/svg+xml')
  })

  it('refuses an image of more than 40 million pixels, or whose dimensions it cannot read', () => {
    expect(imageMediaTypeOf(makePng(8000, 5000))).toBe('image/png')
    for (const [width, height] of [
      [20_000, 20_000],
      [8000, 5001],
      [0, 16],
    ] as const) {
      expect(imageMediaTypeOf(makePng(width, height)), `${width} by ${height}`).toBeNull()
    }
    const { jpeg, gif, webp, losslessWebp, avif } = RASTER_IMAGES_OF_24_BY_16
    const huge = {
      jpeg: withBytesAt(jpeg, offsetAfter(jpeg, [0xff, 0xc0]) + 3, [0x4e, 0x20, 0x4e, 0x20]),
      gifScreen: withBytesAt(gif, 6, [0x20, 0x4e, 0x20, 0x4e]),
      gifFrame: withBytesAt(gif, offsetAfter(gif, [0x2c, 0, 0, 0, 0]), [0x20, 0x4e, 0x20, 0x4e]),
      webp: withBytesAt(webp, 26, [0xff, 0x3f, 0xff, 0x3f]),
      losslessWebp: withBytesAt(losslessWebp, 21, [0xff, 0xff, 0xff, 0x0f]),
      avif: withBytesAt(avif, offsetAfter(avif, [0x69, 0x73, 0x70, 0x65]) + 4, [0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20]),
    }
    for (const [name, bytes] of Object.entries(huge)) {
      expect(imageMediaTypeOf(bytes), name).toBeNull()
    }
    for (const [name, bytes] of Object.entries(RASTER_IMAGES_OF_24_BY_16)) {
      expect(imageMediaTypeOf(bytes.subarray(0, 14)), name).toBeNull()
    }
  })

  it('reads a JPEG past its metadata, and refuses one with a marker that has no length before its frame', () => {
    const { jpeg } = RASTER_IMAGES_OF_24_BY_16
    const jpegStartingWith = (start: ReadonlyArray<number>) => new Uint8Array([0xff, 0xd8, ...start, ...jpeg.subarray(2)])
    const exif = [0xff, 0xe1, 0, 16, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8]
    expect(imageMediaTypeOf(jpegStartingWith(exif))).toBe('image/jpeg')
    expect(imageMediaTypeOf(jpegStartingWith([0xff, 0xff, ...exif]))).toBe('image/jpeg')
    for (const [name, marker] of [
      ['TEM', 0x01],
      ['a stuffed byte', 0x00],
      ['RST0', 0xd0],
      ['RST7', 0xd7],
      ['a second SOI', 0xd8],
    ] as const) {
      expect(imageMediaTypeOf(jpegStartingWith([0xff, marker, 0, 2])), name).toBeNull()
    }
  })

  it('refuses a short SVG that takes the page minutes to draw', () => {
    const copies = [1, 2, 3, 4, 5, 6].map(level => `<g id="u${level}">${`<use href="#u${level - 1}"/>`.repeat(10)}</g>`)
    expect(imageMediaTypeOf(svg(`<path id="u0" d="M0 0h8v8z"/>${copies.join('')}`))).toBeNull()
  })

  it('refuses an SVG over 64 KB without reading it', () => {
    expect(imageMediaTypeOf(svgOfLength(64 * 1024 + 1))).toBeNull()
    expect(imageMediaTypeOf(svgOfLength(30_000))).toBe('image/svg+xml')
  })

  it.each([
    '<?xml ',
    '<!--',
    '<!---->',
    '<!DOCTYPE ',
    ' on',
    ' ona',
    ' ',
    '\n',
    'a',
    '<',
    '<a',
    ':',
    'a:',
    '&#',
    '&#1',
    '&#106;',
    '1',
    'javascript',
    'java\n',
    'attributeName',
    'attributeName=" ',
    'attributeName = "a',
    '"',
    '<style>',
    ' style="a',
    'fill= ',
    '<mask>',
    '<title>',
    'data:image/svg+xml;base64,AAAA"',
  ])('answers fast for a hostile SVG made of %j', piece => {
    for (const size of [64 * 1024, 9.5 * 1024 * 1024]) {
      const filler = piece.repeat(Math.floor(size / piece.length) - 10)
      for (const start of ['<svg xmlns="http://www.w3.org/2000/svg">', '', '<', '<?xml ', '<!--', '<svg> on', '<svg>&#', '<svg attributeName="', '<svg><a']) {
        const bytes = text(start + filler)
        expect(
          fastestRunMs(() => imageMediaTypeOf(bytes)),
          `${start} ${size}`,
        ).toBeLessThan(200)
      }
    }
  })
})
