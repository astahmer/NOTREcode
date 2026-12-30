import { Component, Mount } from '@effect/ui'
import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Effect, Match, Schema } from 'effect'
import { Mentions, type MentionSpan } from '@notrecode/runtime-contracts/mention-tokens'
import { type Block, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { copyText } from './clipboard.ts'
import { classes, srOnly } from './design.ts'
import { type Embed, type InlineRef, InlineRefs } from './inline-refs.ts'
import {
  cell,
  codeActions,
  codeBar,
  codeBlock,
  codeFrame,
  codePath,
  codeSpan,
  codeSplit,
  codeSplitLead,
  codeStatus,
  diffBlock,
  diffRow,
  headerCell,
  headingStyle,
  linkTarget,
  prosePath,
  tableFrame,
  tableScroll,
  tableStyle,
  taskBox,
  taskItem,
  topHeadingStyle,
} from './markdown-blocks.ts'
import { buttonClasses } from './button-classes.ts'
import { DiffFence } from './diff-fence.ts'
import { externalLink, linkNodes } from './link-nodes.ts'
import { Highlight, type Token } from './highlight.ts'
import { toneClasses } from './highlight-tones.ts'
import { slotItems } from './slot-items.ts'

/**
 * Markdown as Effect UI elements, for a `prose` container (`markdown-blocks.ts`): paragraphs, headings, lists, quotes,
 * code and tables, safe links, drawn as elements and never as `innerHTML`. A plugin draws a language's blocks its own way
 * (`markdown.code:<language>`: the diagrams plugin's Mermaid), and draws a named HTML comment (`<!--name …-->`), which
 * is never text, through `markdown.comment:<name>` (NOTREui's card).
 */

/** The words a copy leaves behind: the button says it happened, and its live region says it to a screen reader. */
const said = (frame: Element, button: string, status: string) => {
  const control = frame.querySelector('[data-copy-code]')
  const region = frame.querySelector('[data-copy-status]')
  if (control instanceof HTMLElement) control.textContent = button
  if (region instanceof HTMLElement) region.textContent = status
}

/** The code a block holds, which is exactly what its copy hands over: the text under the `pre`, never its fence. */
const codeOf = (frame: Element): string => frame.querySelector('pre code')?.textContent ?? ''

/**
 * Every code block's copy button, answered by one listener delegated from the document: the timeline redraws on each
 * token that arrives, so a handler bound to a button leaves with the render that drew it, while a click always lands on
 * the block the page shows now. Only the button copies — a click on the code itself is how a person selects part of it.
 * Refused copies get their recovery in the same live region.
 */
let copying = false
const listenForCopies = (document: Document) => {
  if (copying) return
  copying = true
  document.addEventListener('click', event => {
    const clicked = event.target
    if (!(clicked instanceof Element)) return
    const button = clicked.closest('[data-copy-code]')
    const frame = button?.closest('[data-markdown-code]')
    if (frame === null || frame === undefined) return
    Effect.runFork(
      copyText(codeOf(frame)).pipe(
        Effect.tap(copied => Effect.sync(() => said(frame, copied ? 'Copied' : 'Copy', copied ? 'Copied' : 'Select the code and copy it by hand.'))),
      ),
    )
  })
}

/**
 * How the page draws what a message names (`markdown-blocks.ts` `InlineRef`): a `<scheme>:<value>` token as the items a
 * plugin put in `markdown.inline:<scheme>` (`null` when none did: the text stays), and an image as its preview's
 * trigger around `label`. Without it, refs are plain text and code, as anywhere Markdown is drawn without a thread.
 */
export interface MarkdownRefs<Msg> {
  readonly token: (token: Extract<InlineRef, { _tag: 'Token' }>) => View.Children<Msg> | null
  readonly image: (image: Extract<InlineRef, { _tag: 'Image' }>, label: View.Children<Msg>) => View.Children<Msg>
  /**
   * `![alt](target)`: the picture or video itself, in place (DSH draws a reply's `![](path)` inline). Without it an
   * embedded image is drawn as `image` around its alt text (or its name), and a video as its path.
   */
  readonly embed?: (embed: Embed) => View.Children<Msg>
  /** `embed` takes an http(s) target with no known extension as a picture: a forge names an attached one by an id alone. */
  readonly remoteEmbeds?: boolean
  /** An `@kind:target` mention in the text, as the chip the composer drew it with; without it the token stays text. */
  readonly mention?: (span: MentionSpan) => View.Children<Msg>[number]
  /**
   * Inline code naming a file (`src/a.ts:42`, `codePath`) goes to `path` too, around its own text: an answer's, where
   * a span is how an agent points at code. Without it only a link's target does, as a document's Markdown reads.
   */
  readonly codePaths?: boolean
  /** A workspace file the text links to, around its label: what opens it (`PathOpener`), `null` to keep it code. */
  readonly path?: (target: { readonly path: string; readonly line: number | undefined }, label: View.Children<Msg>) => View.Children<Msg> | null
  /**
   * A closed fenced block's actions (`CodeBlockAction`) as the split's trailing half: the chevron beside Copy that opens
   * them in a menu. Without it, or with nothing for this language, the bar draws Copy alone and no chevron. `key` is
   * the block's own in this text: a menu is a child of the view, and two children never share a key.
   */
  readonly codeMenu?: (block: CodeOf, key: string) => View.Children<Msg> | undefined
  /** The thread the text is in, handed to the `markdown.code:<language>` and `markdown.comment:<name>` items that draw a block. */
  readonly threadId?: string
  /**
   * What tells this text's drawn blocks apart from every other text's in the same view (the timeline's message key): an
   * item is a child component of the view, and two children never share a key. Without it, the block's code does.
   */
  readonly key?: string
  /**
   * A single newline inside a paragraph is a line break, as Claude.ai and GitHub comments draw an answer (`remark-breaks`):
   * an agent's three-line reply stays three lines. Without it, CommonMark joins the lines.
   */
  readonly breaks?: boolean
}

/** A fenced block as its actions and its slot items read it: the fence's language and the code between the fences. */
interface CodeOf {
  readonly language: string
  readonly text: string
}

/** One ref drawn by `refs`, around what the text showed for it (`shown`): an unclaimed token keeps `shown`. */
const refNode = <Msg>(refs: MarkdownRefs<Msg>, ref: InlineRef, shown: View.Children<Msg>): View.Children<Msg> =>
  ref._tag === 'Image' ? refs.image(ref, shown) : (refs.token(ref) ?? shown)

/**
 * Plain text with its `![alt](target)` drawn as the image they name (the chip around the alt text) and the rest through
 * `bareRefs`: a person's message is drawn without Markdown, and its `![` and `](` were left around the chip.
 */
const bareNodes = <Msg>(h: Html.H<Msg>, text: string, refs: MarkdownRefs<Msg>): View.Children<Msg> =>
  text.split(InlineRefs.embedPiece).flatMap<View.Children<Msg>[number]>((piece, index) => {
    const match = index % 2 === 1 ? InlineRefs.embed.exec(piece) : null
    const embed = match === null ? null : InlineRefs.embedOf(match[1] ?? '', match[2] ?? '')
    if (embed === null || embed.kind !== 'image') return bareRefs(h, piece, refs)
    return refs.image({ _tag: 'Image', uri: embed.uri, name: embed.name }, [embed.alt === '' ? embed.name : embed.alt])
  })

const bareRefs = <Msg>(h: Html.H<Msg>, text: string, refs: MarkdownRefs<Msg>): View.Children<Msg> =>
  text.split(InlineRefs.bare).flatMap<View.Children<Msg>[number]>((part, index) => {
    if (part === '') return []
    // `split` puts the captured refs at the odd indexes.
    const ref = index % 2 === 1 ? InlineRefs.of(part) : null
    if (ref !== null) return refNode(refs, ref, [part])
    if (index % 2 === 1) return [externalLink(h, part, [part]) ?? part]
    return refs.codePaths === true && refs.path !== undefined ? prosePaths(part, refs) : shortIds(part, refs)
  })

/** Plain text with each absolute file path it names offered to `path`, as a code span naming it is; one it declines stays text. */
const prosePaths = <Msg>(text: string, refs: MarkdownRefs<Msg>): View.Children<Msg> =>
  text.split(prosePath).flatMap<View.Children<Msg>[number]>((part, index) => {
    if (part === '') return []
    const file = index % 2 === 1 ? codePath(part) : null
    return (file === null ? null : refs.path?.(file, [part])) ?? shortIds(part, refs)
  })

/** Plain text with each bare id (`67cd6304`, `trg_ae18f58e`) offered as an `id` token: one nothing claims stays its text. */
const shortIds = <Msg>(text: string, refs: MarkdownRefs<Msg>): View.Children<Msg> =>
  text.split(InlineRefs.prefixedId).flatMap<View.Children<Msg>[number]>((piece, at) =>
    at % 2 === 1
      ? (refs.token({ _tag: 'Token', scheme: 'id', value: InlineRefs.prefixedValue(piece) }) ?? [piece])
      : piece.split(InlineRefs.shortId).flatMap<View.Children<Msg>[number]>((part, index) => {
          if (part === '') return []
          return index % 2 === 1 ? (refs.token({ _tag: 'Token', scheme: 'id', value: part }) ?? [part]) : [part]
        }),
  )

/**
 * Plain text with its mentions, bare refs (`refs`) and http(s) addresses drawn: `@thread:t1`, `jj:kxqp`, `shots/a.png`,
 * `https://…`. A person's message and the text of an answer are drawn with this, so each reads the same in both.
 */
export const refNodes = <Msg>(h: Html.H<Msg>, text: string, refs: MarkdownRefs<Msg> | undefined): View.Children<Msg> => {
  if (refs === undefined) return linkNodes(h, text)
  const mention = refs.mention
  if (mention === undefined) return bareNodes(h, text, refs)
  const pieces: Array<View.Children<Msg>[number]> = []
  let at = 0
  for (const span of Mentions.spans(text)) {
    pieces.push(...bareNodes(h, text.slice(at, span.start), refs), mention(span))
    at = span.end
  }
  pieces.push(...bareNodes(h, text.slice(at), refs))
  return pieces
}

/** Inline code, `**strong**`, `*emphasis*` and safe links, a bare http(s) address included; everything else stays text, so a payload in the answer stays text. */
const inline = <Msg>(h: Html.H<Msg>, text: string, refs: MarkdownRefs<Msg> | undefined, links = true): View.Children<Msg> =>
  text
    .split(InlineRefs.inline)
    .filter(piece => piece !== '')
    .flatMap<View.Children<Msg>[number]>(piece => {
      if (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`')) {
        const text = piece.slice(1, -1)
        const code = h.code.class(codeSpan).children(text)
        const ref = refs === undefined ? null : InlineRefs.of(text)
        if (refs !== undefined && ref !== null) return refNode(refs, ref, [code])
        const opens = links && InlineRefs.wholeUrl.test(text) ? externalLink(h, text, [code]) : null
        if (opens !== null) return [opens]
        if (refs === undefined) return [code]
        const file = refs.codePaths === true ? codePath(text) : null
        const opened = file === null ? null : (refs.path?.(file, [text]) ?? null)
        return opened ?? refs.token({ _tag: 'Token', scheme: 'code', value: text }) ?? [code]
      }
      if (piece.length > 4 && piece.startsWith('**') && piece.endsWith('**')) return [h.strong.children(...inline(h, piece.slice(2, -2), refs, links))]
      if (piece.length > 2 && /^([*_])[^*_\s][^\n]*\1$/u.test(piece) && !piece.startsWith('**'))
        return [h.em.children(...inline(h, piece.slice(1, -1), refs, links))]
      const embedded = links ? InlineRefs.embed.exec(piece) : null
      if (embedded !== null) {
        const alt = embedded[1] ?? ''
        const embed = (refs?.remoteEmbeds === true ? InlineRefs.remoteEmbedOf : InlineRefs.embedOf)(alt, embedded[2] ?? '')
        // Something `![…](…)` cannot show (a page, a script) stays its alt text: never a stray `!` before a link.
        if (embed === null || refs === undefined) return [alt === '' ? (embed?.name ?? embedded[2] ?? '') : alt]
        if (refs.embed !== undefined) return refs.embed(embed)
        return embed.kind === 'image'
          ? refs.image({ _tag: 'Image', uri: embed.uri, name: embed.name }, [alt === '' ? embed.name : alt])
          : [h.code.class(codeSpan).attr('data-file-path', embed.uri).children(embed.uri)]
      }
      const link = links ? InlineRefs.link.exec(piece) : null
      if (link === null) return links ? refNodes(h, InlineRefs.autolink.exec(piece)?.[1] ?? piece, refs) : [piece]
      const label = inline(h, link[1] ?? '', undefined, false)
      const image = refs === undefined ? null : InlineRefs.imageOf(link[2] ?? '')
      if (refs !== undefined && image !== null) return refs.image(image, label)
      const raw = (link[2] ?? '').trim()
      const address = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw
      const external = externalLink(h, address, label)
      if (external !== null) return [external]
      const target = linkTarget(address)
      if (target._tag === 'Path')
        return (
          refs?.path?.({ path: target.path, line: target.line }, label) ?? [
            h.code
              .class(codeSpan)
              .attr('data-file-path', target.path)
              .children(...label),
          ]
        )
      return label
    })

/** One token as a node: a coloured span, or bare text in the code's own colour. */
const tokenNode = (document: Document, token: Token): Node => {
  if (token.tone === null) return document.createTextNode(token.text)
  const span = document.createElement('span')
  span.className = toneClasses[token.tone]
  span.textContent = token.text
  return span
}

/**
 * A closed fence's code, coloured once the highlighter has its grammar (`highlight.ts`): the plain text the view drew
 * stays until then, and stays for good when the highlighter leaves it plain. The text never changes, only its spans, so
 * a copy and a selection read exactly what the view drew.
 */
export const CodeHighlight = Mount.make('CodeHighlight', { args: { code: Schema.String, language: Schema.String } }, (element: Element, args) =>
  Highlight.lines(args).pipe(
    Effect.tap(lines =>
      Effect.sync(() => {
        if (lines === null || element.textContent !== args.code) return
        const document = element.ownerDocument
        element.replaceChildren(
          ...lines.flatMap((line, index) => [...(index === 0 ? [] : [document.createTextNode('\n')]), ...line.map(token => tokenNode(document, token))]),
        )
      }),
    ),
  ),
)

/** The bar's Copy: its own press, and the leading half of the split when the block has commands behind its chevron. */
const copyOf = <Msg>(h: Html.H<Msg>, className: string) =>
  h.button.class(className).attr('type', 'button').attr('data-copy-code', '').attr('aria-label', 'Copy the code').children('Copy')

/**
 * A fenced block: its language, the plugins' buttons and its copy button in a bar, the code below, one frame around
 * both. Once the fence closes, the items a plugin put in `markdown.code:<language>` draw in the code's place; the code
 * stays in the frame, hidden, so Copy still hands it over.
 */
const codeFrameOf = <Msg>(h: Html.H<Msg>, item: Extract<Block, { _tag: 'Code' }>, refs: MarkdownRefs<Msg> | undefined, at: number) => {
  const closed = item.open !== true
  const language = item.language.toLowerCase()
  // The block's place in its text: blocks above it are complete, so the key holds while the answer streams on.
  const key = `${refs?.key ?? `${language}:${item.text}`}:code-${at}`
  const drawn =
    closed && language !== ''
      ? slotItems(h, {
          slot: `markdown.code:${language}`,
          params: { threadId: refs?.threadId ?? '', language, text: item.text },
          // The same code as props: an item that declares them draws it in its first frame, one that reads its params a frame later.
          live: { language, text: item.text },
          key,
          // The code the person was reading stays in sight while the item's own code loads, so closing the fence blanks nothing.
          pending: () => h.pre.class(codeBlock).children(h.code.children(item.text)),
        })
      : []
  const diff = drawn.length === 0 && DiffFence.is(language)
  // Copy leads; the chevron beside it opens what the block's language offers, and only then is there a second half.
  const menu = closed ? refs?.codeMenu?.({ language, text: item.text }, key) : undefined
  const actions = menu === undefined || menu.length === 0 ? undefined : menu
  const frame = h.div
    .class(codeFrame)
    .attr('data-markdown-code', 'copy')
    .children(
      h.div.class(codeBar).children(
        h.span.attr('data-code-language', '').children(item.language),
        h.span.class(codeActions).children(
          ...(actions === undefined
            ? [copyOf(h, buttonClasses.secondarySm)]
            : [
                h.span
                  .class(codeSplit)
                  .attr('data-code-split', '')
                  .children(copyOf(h, classes(buttonClasses.secondarySm, codeSplitLead)), ...actions),
              ]),
        ),
      ),
      ...(drawn.length === 0 ? [] : [h.div.attr('data-code-drawn', language).children(...drawn)]),
      h.pre
        .class(diff ? diffBlock : codeBlock)
        .attr('data-language', item.language)
        .attr('hidden', drawn.length > 0 ? '' : undefined)
        .children(
          // A diff is drawn row by row as it streams: a row's role is known from its first character.
          diff
            ? h.code.children(
                ...DiffFence.rows(item.text).flatMap((row, index) => [
                  ...(index === 0 ? [] : ['\n']),
                  h.span.class(diffRow[row.kind]).attr('data-diff-row', row.kind).children(row.text),
                ]),
              )
            : // A fence still streaming changes on every token: it is coloured once its closing fence arrives, unless a
              // plugin draws it instead.
              item.open === true || drawn.length > 0 || Highlight.languageOf(item.language) === undefined
              ? h.code.children(item.text)
              : h.code
                  .key(`code:${item.language}:${item.text}`)
                  .onMount(CodeHighlight({ code: item.text, language: item.language }).pipe(Mount.map(() => Component.noop)))
                  .children(item.text),
        ),
      h.span.class(classes(srOnly, codeStatus)).attr('role', 'status').attr('aria-live', 'polite').attr('data-copy-status', '').children(''),
    )
  return drawn.length === 0 ? frame : frame.key(key)
}

/**
 * A named HTML comment (`<!--name …-->`): the items a plugin put in `markdown.comment:<name>`, where it stands, and
 * nothing when no plugin claims it, so the comment stays hidden as HTML keeps it. Its `text` and `open` are live props:
 * the item stays mounted while the body streams in and when `-->` closes it, so it can draw what has arrived.
 */
const commentOf = <Msg>(h: Html.H<Msg>, item: Extract<Block, { _tag: 'Comment' }>, refs: MarkdownRefs<Msg> | undefined, at: number) => {
  const key = `${refs?.key ?? `comment:${item.name}`}:comment-${at}`
  const drawn = slotItems(h, {
    slot: `markdown.comment:${item.name}`,
    params: { threadId: refs?.threadId ?? '', name: item.name },
    live: { text: item.text, open: String(item.open === true) },
    key,
  })
  return drawn.length === 0
    ? []
    : [
        h.div
          .key(key)
          .attr('data-markdown-comment', item.name)
          .children(...drawn),
      ]
}

const table = <Msg>(h: Html.H<Msg>, item: Extract<Block, { _tag: 'Table' }>, refs: MarkdownRefs<Msg> | undefined) =>
  h.div
    .class(tableFrame)
    .attr('data-markdown-table-frame', '')
    .children(
      h.div
        .class(tableScroll)
        .attr('data-markdown-table', 'scroll')
        .children(
          h.table.class(tableStyle).children(
            h.thead.children(
              h.tr.children(
                ...item.header.map((text, column) => {
                  const align = item.align[column] ?? 'left'
                  return h.th
                    .class(headerCell[align])
                    .attr('data-align', align)
                    .children(...inline(h, text, refs))
                }),
              ),
            ),
            h.tbody.children(
              ...item.rows.map(row =>
                h.tr.children(
                  ...row.map((text, column) => {
                    const align = item.align[column] ?? 'left'
                    return h.td
                      .class(cell[align])
                      .attr('data-align', align)
                      .children(...inline(h, text, refs))
                  }),
                ),
              ),
            ),
          ),
        ),
    )

/**
 * `refs` for the blocks of one list item, which are counted from the item's own start: its place joins the text's key, so
 * the blocks of two steps never share one. A text with no key keeps none: its blocks go by their code.
 */
const within = <Msg>(refs: MarkdownRefs<Msg> | undefined, place: string): MarkdownRefs<Msg> | undefined =>
  refs?.key === undefined ? refs : { ...refs, key: `${refs.key}:item-${place}` }

const list = <Msg>(h: Html.H<Msg>, item: Extract<Block, { _tag: 'List' }>, refs: MarkdownRefs<Msg> | undefined): View.Children<Msg>[number] =>
  (item.ordered ? h.ol : h.ul).attr('start', item.start === undefined ? undefined : String(item.start)).children(
    ...item.items.map((entry, place) => {
      const nested = entry.nested.map((each, index) => list(h, each, within(refs, `${place}.${index}`)))
      if (entry.blocks !== undefined) return h.li.children(...blocksOf(h, entry.blocks, within(refs, String(place))), ...nested)
      const task = /^\[([ xX])\]\s+(?=\S)/u.exec(entry.text)
      if (task === null) return h.li.children(...inline(h, entry.text, refs), ...nested)
      // Read-only, as GitHub draws another person's list: the file or the message it comes from is what changes it.
      const done = task[1] !== ' '
      return h.li
        .class(taskItem)
        .attr('data-markdown-task', done ? 'done' : 'open')
        .children(
          h.input
            .class(taskBox)
            .attr('type', 'checkbox')
            .attr('checked', done ? '' : undefined)
            .attr('aria-label', done ? 'Done' : 'Not done')
            .attr('aria-readonly', 'true')
            .disabled(true)
            .attr('tabindex', '-1'),
          ...inline(h, entry.text.slice(task[0].length), refs),
          ...nested,
        )
    }),
  )

const block = <Msg>(h: Html.H<Msg>, item: Exclude<Block, { _tag: 'Comment' }>, refs: MarkdownRefs<Msg> | undefined, at: number) => {
  return Match.valueTags(item, {
    Paragraph: item => {
      return h.p.children(
        ...(refs?.breaks === true
          ? item.text.split('\n').flatMap((line, index) => (index === 0 ? inline(h, line, refs) : [h.br, ...inline(h, line, refs)]))
          : inline(h, item.text, refs)),
      )
    },
    Heading: item =>
      h.p
        .class(item.level <= 2 ? topHeadingStyle : headingStyle)
        .attr('data-markdown-heading', String(item.level))
        .children(...inline(h, item.text, refs)),
    List: item => list(h, item, within(refs, `at-${at}`)),
    Code: item => codeFrameOf(h, item, refs, at),
    Quote: item => h.blockquote.children(...inline(h, item.text, refs)),
    Table: item => table(h, item, refs),
  })
}

/** Blocks as elements, in order: a named comment draws only what a plugin puts in its slot. */
const blocksOf = <Msg>(h: Html.H<Msg>, items: ReadonlyArray<Block>, refs: MarkdownRefs<Msg> | undefined) =>
  items.flatMap((item, at) => (item._tag === 'Comment' ? commentOf(h, item, refs, at) : [block(h, item, refs, at)]))

/** Markdown as elements, for a `prose` container; `refs` draws what the message names (revisions, images). */
export const markdownNodes = <Msg>(h: Html.H<Msg>, source: string, refs?: MarkdownRefs<Msg>) => {
  if (globalThis.document !== undefined) listenForCopies(globalThis.document)
  return blocksOf(h, parseBlocks(source), refs)
}

/**
 * One line of Markdown as phrasing content (inline code, `**strong**` and `*emphasis*`, no links): a title drawn inside a button or a
 * row, where a block or a nested link would not belong.
 */
export const InlineMarkdown = <Msg>(h: Html.H<Msg>, text: string): View.Children<Msg> => inline(h, text, undefined, false)
