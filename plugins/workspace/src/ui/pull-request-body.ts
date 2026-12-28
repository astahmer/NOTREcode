import { InlineRefs } from '@notrecode/web-plugin/inline-refs'

/**
 * A pull request description as the page draws it. A forge takes HTML inside Markdown, and descriptions use it for
 * pictures (`<img>`), folded parts (`<details>`) and layout; the Markdown renderer draws text only. So the few tags a
 * description uses become Markdown, a folded part stays one, layout tags go, and any other tag stays the text it is.
 * Code, fenced or inline, is never touched. Nothing here makes HTML: what comes out is still drawn as text nodes.
 */

export type BodyPart =
  | { readonly _tag: 'Markdown'; readonly text: string }
  | { readonly _tag: 'Fold'; readonly summary: string; readonly open: boolean; readonly parts: ReadonlyArray<BodyPart> }

/** A picture the description shows, and the page the description links it to, if any. */
interface BodyPicture {
  readonly uri: string
  readonly href: string | null
}

export interface PullRequestBody {
  readonly parts: ReadonlyArray<BodyPart>
  readonly pictures: ReadonlyArray<BodyPicture>
}

/** Stands for a piece of code while the text around it changes: a private-use character no description writes. */
const mark = '\uE000'
const kept = new RegExp(`${mark}(\\d+)${mark}`, 'gu')

const attributes = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`
const tag = (names: string, flags = 'giu') => new RegExp(String.raw`<(?:${names})(?=[\s/>])${attributes}>`, flags)
const pair = (names: string) => new RegExp(String.raw`<(${names})(?=[\s>])(${attributes})>([\s\S]*?)</\1\s*>`, 'giu')

const entities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['#39', "'"],
  ['nbsp', ' '],
])
const decoded = (text: string) => text.replace(/&(amp|lt|gt|quot|#39|nbsp);/gu, (_, name: string) => entities.get(name) ?? '')

const attribute = (source: string, name: string): string => {
  const found = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`, 'iu').exec(source)
  return decoded(found?.[1] ?? found?.[2] ?? found?.[3] ?? '').trim()
}

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim()
const label = (text: string) => oneLine(text.replace(/[[\]|<>]/gu, ' '))
const target = (address: string) => `<${address.replace(/[<>\s|]/gu, encodeURIComponent)}>`

/** Whole-line fences first, then inline code, each replaced by its mark. */
const keepCode = (text: string, code: Array<string>): string => {
  const keep = (piece: string) => `${mark}${code.push(piece) - 1}${mark}`
  const lines: Array<string> = []
  let fence: { readonly end: string; readonly lines: Array<string> } | null = null
  for (const line of text.split('\n')) {
    const marker = /^\s*(```|~~~)/u.exec(line)?.[1]
    if (fence !== null) {
      fence.lines.push(line)
      if (marker !== fence.end) continue
      lines.push(keep(fence.lines.join('\n')))
      fence = null
    } else if (marker === undefined) lines.push(line)
    else fence = { end: marker, lines: [line] }
  }
  if (fence !== null) lines.push(keep(fence.lines.join('\n')))
  return lines.join('\n').replace(/(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/gu, keep)
}

const restoreCode = (text: string, code: ReadonlyArray<string>) => text.replace(kept, (_, index: string) => code[Number(index)] ?? '')

/** A `<table>` as a Markdown one, its first row the header; a nested one, or one that holds a code block, keeps its cells as text. */
const tableText = (inner: string, code: ReadonlyArray<string>): string => {
  const block = [...inner.matchAll(kept)].some(([, index]) => code[Number(index)]?.includes('\n') === true)
  if (block || /<table/iu.test(inner)) return inner
  const rows = [...inner.matchAll(pair('tr'))].map(([, , , row = '']) =>
    [...row.matchAll(pair('td|th'))].map(([, , , cell = '']) => oneLine(cell.replace(/\|/gu, String.raw`\|`))),
  )
  const width = Math.max(0, ...rows.map(row => row.length))
  if (width === 0) return inner
  const line = (cells: ReadonlyArray<string>) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`
  const [header = [], ...rest] = rows
  return `\n\n${[line(header), line(Array.from({ length: width }, () => '---')), ...rest.map(line)].join('\n')}\n\n`
}

const linkedPicture = /\[\s*(!\[[^\]\n]*\]\((<[^<>\n]+>|[^()\s]+)(?:\s+"[^"]*")?\))\s*\]\((<[^<>\n]+>|[^()\s]+)(?:\s+"[^"]*")?\)/gu
const unwrapped = (address: string) => (address.startsWith('<') ? address.slice(1, -1) : address)

const toMarkdown = (source: string, code: Array<string>, links: Map<string, string>): string => {
  const keep = (piece: string) => `${mark}${code.push(piece) - 1}${mark}`
  const wrapped = (around: string) => (_: string, _name: string, _attributes: string, inner: string) => {
    const text = inner.trim()
    return text === '' || text.includes('\n') || text.includes(around) ? inner : `${around}${text}${around}`
  }
  return (
    source
      .replace(/<!--[\s\S]*?-->/gu, '')
      .replace(tag('img'), image => {
        const address = attribute(image, 'src')
        return address === '' ? '' : `![${label(attribute(image, 'alt'))}](${target(address)})`
      })
      // GitLab writes a picture's size after it: `![shot](/uploads/…){width=600 height=400}`.
      .replace(/(!\[[^\]\n]*\]\([^)\n]*\))\{[^{}\n]*\}/gu, '$1')
      .replace(/^(\s*\|.*)$/gmu, row => row.replace(tag('br'), ' '))
      .replace(pair('td|th'), cell => cell.replace(tag('br'), ' '))
      .replace(tag('br'), '\n')
      .replace(tag('hr'), '\n\n---\n\n')
      .replace(pair('code|kbd|samp|tt'), (_, _name: string, _attributes: string, inner: string) => {
        const text = oneLine(decoded(inner))
        return text === '' || text.includes('`') || text.includes(mark) ? inner : keep(`\`${text}\``)
      })
      .replace(pair('b|strong'), wrapped('**'))
      .replace(pair('i|em'), wrapped('*'))
      .replace(pair('a'), (_, _name: string, attrs: string, inner: string) => {
        const address = attribute(attrs, 'href')
        const text = oneLine(inner)
        if (address === '' || text === '') return inner
        return text.startsWith('![') ? `[${text}](${target(address)})` : `[${label(text)}](${target(address)})`
      })
      .replace(linkedPicture, (_, picture: string, address: string, href: string) => {
        links.set(decoded(unwrapped(address)), decoded(unwrapped(href)))
        return picture
      })
      .replace(pair('h[1-6]'), (_, name: string, _attributes: string, inner: string) => `\n\n${'#'.repeat(Number(name.slice(1)))} ${oneLine(inner)}\n\n`)
      .replace(pair('table'), (_, _name: string, _attributes: string, inner: string) => tableText(inner, code))
      .replace(tag('li'), '\n- ')
      .replace(tag('/?(?:p|div|center|section|ul|ol|table|tr|pre|figure)'), '\n\n')
      .replace(tag('/?(?:li|picture|source|sub|sup|span|font|thead|tbody|td|th|figcaption|u|ins|small)'), '')
  )
}

/** A fold's summary is one line of plain text: its marks would not be drawn. */
const summaryText = (text: string, code: ReadonlyArray<string>) =>
  oneLine(
    decoded(restoreCode(text, code).replace(/<[^>]*>/gu, ' '))
      .replace(/^\s*#+\s/u, '')
      .replace(/\*\*|`/gu, ''),
  ) || 'Details'

interface Level {
  readonly parts: Array<BodyPart>
  readonly open: boolean
  summary: string
}

const partsOf = (text: string, code: ReadonlyArray<string>): ReadonlyArray<BodyPart> => {
  const top: Level = { parts: [], open: false, summary: '' }
  const levels: Array<Level> = [top]
  const add = (parts: Array<BodyPart>, piece: string) => {
    const drawn = restoreCode(decoded(piece), code)
      .replace(/\n{3,}/gu, '\n\n')
      .replace(/^\n+|\s+$/gu, '')
    if (drawn.trim() !== '') parts.push({ _tag: 'Markdown', text: drawn })
  }
  const close = () => {
    const level = levels.pop()
    if (level !== undefined) levels.at(-1)?.parts.push({ _tag: 'Fold', summary: level.summary || 'Details', open: level.open, parts: level.parts })
  }
  for (const piece of text.split(
    new RegExp(String.raw`(<details(?=[\s>])${attributes}>|</details\s*>|<summary(?=[\s>])${attributes}>[\s\S]*?</summary\s*>)`, 'iu'),
  )) {
    const level = levels.at(-1) ?? top
    if (/^<details[\s>]/iu.test(piece)) levels.push({ parts: [], open: /\sopen(?=[\s=>])/iu.test(piece), summary: '' })
    else if (/^<\/details/iu.test(piece)) {
      if (levels.length > 1) close()
    } else if (/^<summary[\s>]/iu.test(piece) && level !== top && level.summary === '') level.summary = summaryText(piece, code)
    else add(level.parts, piece)
  }
  // A forge folds to the end what nobody closed.
  while (levels.length > 1) close()
  return top.parts
}

const picturesOf = (parts: ReadonlyArray<BodyPart>): ReadonlyArray<string> =>
  parts.flatMap(part =>
    part._tag === 'Fold'
      ? picturesOf(part.parts)
      : keepCode(part.text, [])
          .split(InlineRefs.embedPiece)
          .flatMap(piece => {
            const match = InlineRefs.embed.exec(piece)
            const embed = match === null ? null : InlineRefs.remoteEmbedOf(match[1] ?? '', match[2] ?? '')
            return embed?.kind === 'image' ? [embed.uri] : []
          }),
  )

/** The description's parts in order, and every picture they show, each once. */
export const pullRequestBody = (body: string): PullRequestBody => {
  const code: Array<string> = []
  const links = new Map<string, string>()
  const text = toMarkdown(keepCode(body.replace(/\r\n?/gu, '\n').replaceAll(mark, ''), code), code, links)
  const parts = partsOf(text, code)
  return { parts, pictures: [...new Set(picturesOf(parts))].map(uri => ({ uri, href: links.get(uri) ?? null })) }
}
