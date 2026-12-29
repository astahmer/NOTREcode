import type { View } from '@effect/ui'
import { processState } from '@notrecode/kernel/process-state'
import type { Html } from '@effect/ui/html'
import type { KernelClient } from '@notrecode/web-plugin/client'
import type { Element, Nodes, Properties } from 'hast'
import { raw } from 'hast-util-raw'
import { defaultSchema, sanitize } from 'hast-util-sanitize'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { newlineToBreak } from 'mdast-util-newline-to-break'
import { toHast } from 'mdast-util-to-hast'
import { gfm } from 'micromark-extension-gfm'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestImageText } from '../../domain/pull-request-image.ts'
import { taskListMarkerOffset } from '../../domain/markdown-task-edits.ts'
import { css } from '@notrecode/design/css'
import { firstAddressOfSrcset, schemeOfMedia } from './image-sources.ts'
import type { ImageSource } from './image-sources.ts'
import { isPlainPrimaryClick } from './pull-request-row.ts'
import { PullRequestImageView } from './pull-request-image.ts'

const cell = css.class({
  paddingBlock: 0.75,
  paddingInline: 1.25,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  verticalAlign: 'top',
})

const styles = {
  markdown: css.class({
    fontSize: 'sm',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
    minWidth: 0,
    '& :is(p, ul, ol, dl, dd, blockquote, pre, h3, h4, h5, h6)': { margin: 0 },
    '& > :not(:first-child), & :is(blockquote, details, li, div, section, td, th) > :is(p, ul, ol, dl, blockquote, pre, details, div, h3, h4, h5, h6):not(:first-child)':
      {
        marginTop: 1.5,
      },
    '& li > :is(ul, ol):not(:first-child), & li + li': { marginTop: 0.5 },
    '& :is(ul, ol)': { paddingLeft: 2.5 },
    '& li::marker': { color: 'fg-muted' },
    '& :is(strong, b, dt)': { fontWeight: 'semibold' },
  }),
  topHeading: css.class({ fontSize: 'heading', fontWeight: 'semibold', lineHeight: 'snug' }),
  heading: css.class({ fontSize: 'base', fontWeight: 'semibold', lineHeight: 'snug' }),
  link: css.class({ color: 'accent-ink', textUnderlineOffset: '3px' }),
  inlineCode: css.class({ paddingInline: 0.5, borderRadius: 'sm', backgroundColor: 'bg-muted', fontFamily: 'mono', fontSize: 'code' }),
  codeBlock: css.class({
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderRadius: 'lg',
    backgroundColor: 'bg-code',
    overflowX: 'auto',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    overflowWrap: 'normal',
    '& code': { font: 'inherit' },
  }),
  quote: css.class({ paddingLeft: 1.5, borderWidth: '0 0 0 3px', borderStyle: 'solid', borderColor: 'border-strong', color: 'fg-muted' }),
  rule: css.class({ borderWidth: '1px 0 0', borderStyle: 'solid', borderColor: 'border', marginBottom: 0 }),
  summary: css.class({ cursor: 'pointer', fontWeight: 'medium' }),
  task: css.class({ listStyle: 'none' }),
  checkbox: css.class({ marginLeft: '-1.5', marginRight: 0.5, marginBlock: 0, verticalAlign: 'middle' }),
  tableScroll: css.class({ maxWidth: '100%', overflowX: 'auto' }),
  table: css.class({ borderCollapse: 'collapse', overflowWrap: 'normal' }),
  headerCell: css.class({ fontWeight: 'semibold', backgroundColor: 'bg-muted' }),
}

const alignments = {
  left: css.class({ textAlign: 'left' }),
  center: css.class({ textAlign: 'center' }),
  right: css.class({ textAlign: 'right' }),
} satisfies Record<'left' | 'center' | 'right', string>

const alignmentOf = (name: string | undefined): string | undefined => (name === 'left' || name === 'center' || name === 'right' ? alignments[name] : undefined)

const PLAIN_TAGS = [
  'b',
  'dd',
  'del',
  'div',
  'dl',
  'dt',
  'em',
  'i',
  'ins',
  'kbd',
  'p',
  'q',
  's',
  'samp',
  'section',
  'span',
  'strong',
  'sub',
  'sup',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
  'var',
] as const

type PlainTag = (typeof PLAIN_TAGS)[number]

const isPlainTag = (tag: string): tag is PlainTag => PLAIN_TAGS.some(plain => plain === tag)

const DRAWN_TAGS = [
  ...PLAIN_TAGS,
  'a',
  'blockquote',
  'br',
  'code',
  'details',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'img',
  'input',
  'li',
  'ol',
  'picture',
  'pre',
  'source',
  'summary',
  'table',
  'td',
  'th',
]

const TASK_MARKER_ATTRIBUTE = 'dataPrTaskMarker'
const TASK_OFFSET_ATTRIBUTE = 'dataPrTaskOffset'

const taskMarkerOffsets = processState({
  key: '@notrecode/pr-cockpit/markdown#taskMarkerOffsets',
  make: () => new WeakMap<Element, number>(),
})

/** GitHub's own allowlist, less the elements `Markdown` does not draw: those leave their content. */
const SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: DRAWN_TAGS,
  strip: ['script', 'style', 'title', 'textarea', 'iframe', 'noscript'],
  attributes: {
    ...defaultSchema.attributes,
    input: [...(defaultSchema.attributes?.['input'] ?? []), TASK_MARKER_ATTRIBUTE, TASK_OFFSET_ATTRIBUTE],
  },
}

/** A per-parse token keeps raw HTML inputs from claiming a generated task checkbox's marker offset. */
const newTaskMarkerToken = (): string => [...globalThis.crypto.getRandomValues(new Uint32Array(3))].map(part => part.toString(36)).join('-')

const visitElements = (node: Nodes, visit: (element: Element) => void): void => {
  if (node.type === 'element') {
    visit(node)
  }
  if (node.type === 'element' || node.type === 'root') {
    node.children.forEach(child => visitElements(child, visit))
  }
}

const firstElementChild = (node: Element): Element | undefined => node.children.find((child): child is Element => child.type === 'element')

const taskCheckboxOf = (item: Element): Element | undefined => {
  const first = firstElementChild(item)
  if (first?.tagName === 'input') {
    return first.properties['type'] === 'checkbox' ? first : undefined
  }
  if (first?.tagName !== 'p') {
    return undefined
  }
  const inside = firstElementChild(first)
  return inside?.tagName === 'input' && inside.properties['type'] === 'checkbox' ? inside : undefined
}

const markTaskCheckboxes = (source: string, tree: Nodes, token: string): void => {
  visitElements(tree, node => {
    const className = node.properties['className']
    if (node.tagName !== 'li' || !Array.isArray(className) || !className.includes('task-list-item')) {
      return
    }
    const checkbox = taskCheckboxOf(node)
    const start = node.position?.start.offset
    if (checkbox === undefined || start === undefined) {
      return
    }
    const markerOffset = taskListMarkerOffset(source, start)
    if (markerOffset !== null) {
      checkbox.properties[TASK_MARKER_ATTRIBUTE] = token
      checkbox.properties[TASK_OFFSET_ATTRIBUTE] = String(markerOffset)
    }
  })
}

const collectTaskMarkerOffsets = (tree: Nodes, token: string): void => {
  visitElements(tree, node => {
    if (node.tagName !== 'input') {
      return
    }
    const properties = node.properties
    if (properties[TASK_MARKER_ATTRIBUTE] === token) {
      const offset = Number(properties[TASK_OFFSET_ATTRIBUTE])
      if (Number.isInteger(offset)) {
        taskMarkerOffsets.set(node, offset)
      }
    }
    delete properties[TASK_MARKER_ATTRIBUTE]
    delete properties[TASK_OFFSET_ATTRIBUTE]
  })
}

/**
 * Parses a description written in GitHub's dialect: a line break in the source is one on the page, and the HTML it
 * holds is parsed as a browser would, then sanitized. The parsers recurse, so a source nested thousands deep overflows
 * the stack: it is shown as it was written.
 */
export const parseMarkdown = (source: string): Nodes => {
  try {
    const document = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
    newlineToBreak(document)
    const tree = toHast(document, { allowDangerousHtml: true })
    const token = newTaskMarkerToken()
    markTaskCheckboxes(source, tree, token)
    const sanitized = sanitize(raw(tree), SANITIZE_SCHEMA)
    collectTaskMarkerOffsets(sanitized, token)
    return sanitized
  } catch {
    return { type: 'text', value: source }
  }
}

/** Elements nested deeper than this leave their content, as browsers do with HTML at a depth of their own. */
const MAX_DRAWN_DEPTH = 100

const LINK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:'])
const IMAGE_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])

/** The address `url` names from the page at `baseUrl`, or `null` for one whose scheme is not allowed (`javascript:`, `data:`). */
const resolveUrl = (url: string, baseUrl: string, protocols: ReadonlySet<string>): string | null => {
  const resolved = url === '' ? null : URL.parse(url, baseUrl)
  return resolved !== null && protocols.has(resolved.protocol) ? resolved.href : null
}

const textOf = (properties: Properties, name: string): string | undefined => {
  const value = properties[name]
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
}

interface Place {
  readonly depth: number
  readonly inLink: boolean
  readonly inCodeBlock: boolean
  readonly sources: ReadonlyArray<ImageSource>
}

/**
 * Draws a parsed description as elements, never as `innerHTML`: its headings placed under the panel's own `h2`, its
 * relative addresses read from `baseUrl` (the page it was written on).
 */
export const Markdown = <M>(
  h: Html.H<M>,
  options: {
    readonly document: Nodes
    readonly baseUrl: string
    readonly pullRequest: PullRequestTarget
    readonly imageText: PullRequestImageText
    readonly onRemarkLink?: (address: string) => M | undefined
    readonly onTaskListChange?: ((change: { readonly markerOffset: number; readonly checked: boolean }) => M | undefined) | undefined
  },
) => {
  type Content = View.Children<M, KernelClient>[number]
  const { document, baseUrl, pullRequest, imageText, onRemarkLink, onTaskListChange } = options
  let imageCount = 0

  const link = (href: string, children: ReadonlyArray<Content>): Content => {
    const anchor = h.a.class(styles.link).attr('href', href).attr('target', '_blank').attr('rel', 'noreferrer').children(children)
    return onRemarkLink === undefined
      ? anchor
      : anchor.on('click', click => (isPlainPrimaryClick(click) ? onRemarkLink(href) : undefined), { preventDefault: true })
  }

  const image = (properties: Properties, place: Place): ReadonlyArray<Content> => {
    const alt = textOf(properties, 'alt') ?? ''
    const address = resolveUrl(textOf(properties, 'src') ?? '', baseUrl, IMAGE_PROTOCOLS)
    if (address === null) {
      return [alt]
    }
    imageCount += 1
    return [
      PullRequestImageView(h, {
        key: `${imageText._tag === 'Remark' ? imageText.id : imageText._tag === 'Description' ? 'description' : 'unsent'}:${imageCount}`,
        props: {
          pullRequest,
          imageText,
          sources: place.sources,
          address,
          alt,
          width: textOf(properties, 'width') ?? null,
          height: textOf(properties, 'height') ?? null,
          inLink: place.inLink,
        },
      }),
    ]
  }

  const sourcesOf = (picture: Element): ReadonlyArray<ImageSource> =>
    picture.children.flatMap(child => {
      if (child.type !== 'element' || child.tagName !== 'source') {
        return []
      }
      const scheme = schemeOfMedia(textOf(child.properties, 'media'))
      const srcset = child.properties['srcSet']
      const first = firstAddressOfSrcset(Array.isArray(srcset) ? String(srcset[0] ?? '') : (textOf(child.properties, 'srcSet') ?? ''))
      const address = resolveUrl(first, baseUrl, IMAGE_PROTOCOLS)
      return scheme === 'unsupported' || address === null ? [] : [{ scheme: scheme === 'any' ? null : scheme, address }]
    })

  const element = (node: Element, place: Place): ReadonlyArray<Content> => {
    const { tagName, properties } = node
    const children = (inside: Partial<Place> = {}) => contents(node.children, { ...place, ...inside, depth: place.depth + 1 })
    const alignment = alignmentOf(textOf(properties, 'align') ?? '')
    if (place.depth > MAX_DRAWN_DEPTH) {
      return children()
    }
    if (isPlainTag(tagName)) {
      return [h[tagName].class(alignment).children(children())]
    }
    switch (tagName) {
      case 'a': {
        // A footnote's links lead to places of this document, which has no addresses here.
        if ('dataFootnoteBackref' in properties) {
          return []
        }
        const href = 'dataFootnoteRef' in properties ? null : resolveUrl(textOf(properties, 'href') ?? '', baseUrl, LINK_PROTOCOLS)
        return href === null ? children() : [link(href, children({ inLink: true }))]
      }
      case 'img':
        return image(properties, place)
      case 'picture':
        return children({ sources: sourcesOf(node) })
      case 'br':
        return [h.br]
      case 'hr':
        return [h.hr.class(styles.rule)]
      case 'h1':
        return [h.h3.class(`${styles.topHeading} ${alignment ?? ''}`).children(children())]
      case 'h2':
        return [h.h4.class(`${styles.topHeading} ${alignment ?? ''}`).children(children())]
      case 'h3':
        return [h.h5.class(`${styles.heading} ${alignment ?? ''}`).children(children())]
      case 'h4':
      case 'h5':
      case 'h6':
        return [h.h6.class(`${styles.heading} ${alignment ?? ''}`).children(children())]
      case 'blockquote':
        return [h.blockquote.class(styles.quote).children(children())]
      case 'pre':
        return [h.pre.class(styles.codeBlock).children(children({ inCodeBlock: true }))]
      case 'code':
        return [h.code.class(place.inCodeBlock ? undefined : styles.inlineCode).children(children())]
      case 'details':
        return [h.details.attr('open', properties['open'] === true ? '' : undefined).children(children())]
      case 'summary':
        return [h.summary.class(styles.summary).children(children())]
      case 'ol':
        return [h.ol.attr('start', textOf(properties, 'start')).children(children())]
      case 'li':
        return [h.li.class(Array.isArray(properties['className']) ? styles.task : undefined).children(children())]
      case 'input': {
        const checked = properties['checked'] === true
        const markerOffset = taskMarkerOffsets.get(node)
        if (onTaskListChange === undefined || markerOffset === undefined) {
          return [
            h.input
              .class(styles.checkbox)
              .attr('type', 'checkbox')
              .attr('aria-label', checked ? 'Done' : 'Not done')
              .attr('checked', checked ? '' : undefined)
              .disabled(true),
          ]
        }
        return [
          h.input
            .class(styles.checkbox)
            .attr('type', 'checkbox')
            .attr('name', 'markdown-task')
            .attr('aria-label', 'Toggle task')
            .checked(checked)
            .on('change', ({ checked: wanted }) => onTaskListChange({ markerOffset, checked: wanted })),
        ]
      }
      case 'table':
        return [h.div.class(styles.tableScroll).children(h.table.class(styles.table).children(children()))]
      case 'th':
      case 'td':
        return [
          h[tagName]
            .class(`${cell} ${tagName === 'th' ? styles.headerCell : ''} ${alignment ?? alignments.left ?? ''}`)
            .attr('colspan', textOf(properties, 'colSpan'))
            .attr('rowspan', textOf(properties, 'rowSpan'))
            .children(children()),
        ]
      default:
        return children()
    }
  }

  const contents = (nodes: ReadonlyArray<Nodes>, place: Place): ReadonlyArray<Content> =>
    nodes.flatMap(node => (node.type === 'text' ? [node.value] : node.type === 'element' ? element(node, place) : []))

  return h.div
    .class(styles.markdown)
    .children(contents(document.type === 'root' ? document.children : [document], { depth: 0, inLink: false, inCodeBlock: false, sources: [] }))
}
