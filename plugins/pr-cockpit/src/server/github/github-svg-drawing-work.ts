const MARKUP_CHARACTERS: ReadonlySet<string> = new Set(['<', '>', '&', '"', "'"])

const characterOf = (reference: string, digits: string): string => {
  const code = /^x/iu.test(digits) ? Number.parseInt(digits.slice(1), 16) : Number.parseInt(digits, 10)
  const character = code <= 0x10_ff_ff ? String.fromCodePoint(code) : reference
  return MARKUP_CHARACTERS.has(character) ? reference : character
}

export const withTextCharactersDecoded = (text: string): string => text.replaceAll(/&#(x[\da-f]+|\d+);/giu, characterOf)

const MAX_DRAWING_WORK = 120
const MAX_BLUR_REFERENCES = 2
const WORK_PER_BLUR = 12
const PATH_STEPS_PER_WORK = 23
const SHOWN_CHARACTERS_PER_WORK = 2

const EMBEDDED_SVG = /data:image\/svg\+xml;base64,(?<base64>[a-z\d+/]*={0,2})(?=["')])/giu
const EMBEDDED_ADDRESS = /data:/iu

const UNCOUNTED_ELEMENT =
  /<(?!\/|\?xml\s|(?:svg|g|defs|symbol|use|title|desc|a|style|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|image|linearGradient|radialGradient|stop|clipPath|mask|filter|feGaussianBlur)[\s/>])/u
const UNCOUNTED_FUNCTION = /(?<![\w-])(?!(?:url|translate|scale|rotate|matrix|skewX|skewY|rgba?|hsla?)\()[\w-]+\(/iu
const UNREAD_ENCODING = /\sencoding\s*=(?!\s*["'](?:utf-8|us-ascii)["'])/iu
const UNCOUNTED_VALUE = /\\|dasharray|inherit/iu

const STYLE_ELEMENT = /<style[^<>]*>(?<css>[^<]*)(?=<\/style)/gu
const STYLE_ATTRIBUTE = /\sstyle\s*=\s*(?:"(?<double>[^"<]*)"|'(?<single>[^'<]*)')/gu
const STYLE_LEFT_UNREAD = /<style[\s/>]|[\s"'/]style\s*=/u
const UNREADABLE_CSS = /[@=]|\/\*/u
const UNCOUNTED_PROPERTY =
  /(?<![\w-])(?!(?:fill|stroke|color|stop-color|fill-opacity|stroke-opacity|stop-opacity|stroke-width|fill-rule|display|font|font-family|font-size|font-weight|font-style|text-anchor)\s*:)[\w-]+\s*:(?!hover\b)/iu

const COMMENT = /<!--[^<>]*-->/gu
const DRAWN_ELEMENT = /<[a-z]/giu
const PATH_STEP = /\d*\.\d+|\d+|z/giu
const ONE_NUMBER_EDGES = /[hv][\d\s.,+\-e]+/giu
const BLUR = /<feGaussianBlur/gu
const COPY = /<use[\s/>]/gu
const GRADIENT_ATTRIBUTE = /\s(?:fill|stroke)\s*=\s*(?:"\s*url\(#[^\s"'()<>&]+\)\s*"|'\s*url\(#[^\s"'()<>&]+\)\s*')/gu
const GRADIENT_STYLE = /(?<=[\s;{"'])(?:fill|stroke)\s*:\s*url\(#[^\s"'()<>&]+\)\s*(?=[;}"'])/gu
const TEXT_FILTER_ATTRIBUTE = /<text(?:\s[^<>]*)?\sfilter\s*=\s*(?:"\s*url\(#[^\s"'()<>&]+\)\s*"|'\s*url\(#[^\s"'()<>&]+\)\s*')/gu
const MASK_ATTRIBUTE = /\s(?:mask|clip-path)\s*=\s*(?:"\s*url\(#[^\s"'()<>&]+\)\s*"|'\s*url\(#[^\s"'()<>&]+\)\s*')/gu
const REFERENCE = /url\(/giu
const MASK_START = /<(?=(?:mask|clipPath)[\s/>])/u
const MASK_END = /<\/(?:mask|clipPath)/u
const REFERENCE_IN_MASK = /<(?:use|image)[\s/>]|url\(/iu
const TITLE = /<title[^<>]*>[^<]*(?=<\/title)/gu
const TAG_OR_COLLAPSED_SPACE = /<[^<>]*>|[ \t\n\r]+/gu

const countOf = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0

const utf8TextOfBase64 = (base64: string): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(base64, 'base64'))
  } catch {
    return null
  }
}

const hasOnlyCountedStyles = (svg: string): boolean => {
  const styles = [...svg.matchAll(STYLE_ELEMENT), ...svg.matchAll(STYLE_ATTRIBUTE)].map(
    ({ groups }) => groups?.['css'] ?? groups?.['double'] ?? groups?.['single'] ?? '',
  )
  return (
    !STYLE_LEFT_UNREAD.test(svg.replaceAll(STYLE_ELEMENT, '').replaceAll(STYLE_ATTRIBUTE, '')) &&
    styles.every(css => !UNREADABLE_CSS.test(css) && !UNCOUNTED_PROPERTY.test(css))
  )
}

const isCountable = (svg: string): boolean =>
  !EMBEDDED_ADDRESS.test(svg.replaceAll(/[\t\n\r]/gu, '')) &&
  !UNCOUNTED_ELEMENT.test(svg) &&
  !UNCOUNTED_FUNCTION.test(svg) &&
  !UNCOUNTED_VALUE.test(svg) &&
  !UNREAD_ENCODING.test(svg) &&
  hasOnlyCountedStyles(svg)

const contentsOfMasks = (svg: string): ReadonlyArray<string> | null => {
  const masks = svg
    .split(MASK_START)
    .slice(1)
    .map(rest => ({ content: rest.split(MASK_END, 1)[0] ?? '', isClosed: MASK_END.test(rest) }))
  return masks.every(({ content, isClosed }) => isClosed && !REFERENCE_IN_MASK.test(content)) ? masks.map(({ content }) => `<${content}`) : null
}

const pathStepsOf = (svg: string): number => countOf(svg, PATH_STEP) + countOf(svg.match(ONE_NUMBER_EDGES)?.join('') ?? '', PATH_STEP)

const shapesWorkOf = (svg: string): number =>
  countOf(svg, DRAWN_ELEMENT) +
  pathStepsOf(svg) / PATH_STEPS_PER_WORK +
  svg.replaceAll(TITLE, '').replaceAll(TAG_OR_COLLAPSED_SPACE, '').length / SHOWN_CHARACTERS_PER_WORK

type Drawing = { readonly work: number; readonly blurReferences: number }

const NOTHING_DRAWN: Drawing = { work: 0, blurReferences: 0 }
const UNCOUNTED_DRAWING: Drawing = { work: Number.POSITIVE_INFINITY, blurReferences: 0 }

const bothDrawn = (one: Drawing, other: Drawing): Drawing => ({
  work: one.work + other.work,
  blurReferences: one.blurReferences + other.blurReferences,
})

const drawingOf = (svg: string, embedded: Drawing): Drawing => {
  const blurs = countOf(svg, BLUR)
  const withoutGradients = svg.replaceAll(GRADIENT_ATTRIBUTE, '').replaceAll(GRADIENT_STYLE, '')
  const masks = contentsOfMasks(withoutGradients)
  const textFilterReferences = countOf(withoutGradients, TEXT_FILTER_ATTRIBUTE)
  const maskReferences = countOf(withoutGradients, MASK_ATTRIBUTE)
  const isEveryReferenceCounted = countOf(withoutGradients, REFERENCE) === textFilterReferences + maskReferences
  if (!isCountable(svg) || !isEveryReferenceCounted || masks === null || blurs > 1) {
    return UNCOUNTED_DRAWING
  }
  const blurReferences = blurs * textFilterReferences
  const copies = 2 ** countOf(svg, COPY)
  return {
    work: (shapesWorkOf(svg) + embedded.work + maskReferences * shapesWorkOf(masks.join('')) + blurReferences * WORK_PER_BLUR) * copies,
    blurReferences: (blurReferences + embedded.blurReferences) * copies,
  }
}

export const isSvgQuickToDraw = (svg: string): boolean => {
  const drawing = svg.replaceAll(COMMENT, '')
  const embedded = [...drawing.matchAll(EMBEDDED_SVG)].map(({ groups }) => {
    const text = utf8TextOfBase64(groups?.['base64'] ?? '')
    return text === null ? UNCOUNTED_DRAWING : drawingOf(withTextCharactersDecoded(text).replaceAll(COMMENT, ''), NOTHING_DRAWN)
  })
  const { work, blurReferences } = drawingOf(drawing.replaceAll(EMBEDDED_SVG, ''), embedded.reduce(bothDrawn, NOTHING_DRAWN))
  return work <= MAX_DRAWING_WORK && blurReferences <= MAX_BLUR_REFERENCES
}
