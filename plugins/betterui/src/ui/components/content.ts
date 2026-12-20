import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { codeBar, codeBlock, codeFrame, diffBlock, diffRow, prose } from '@notrecode/web-plugin/markdown-blocks'
import { Coerce } from '../../lang/coerce.ts'
import type { ActionValue, Value } from '../../lang/types.ts'
import type { Drawn, RenderContext, Renderers } from '../render-types.ts'
import {
  avatarBadge,
  badge,
  type Child,
  diffLines,
  dotClass,
  field,
  hostOf,
  httpUrl,
  icon,
  imageUrl,
  inkClass,
  isList,
  pairsOf,
  richNodes,
  type Tone,
  toneOf,
  unifiedDiff,
} from './content-rich.ts'

const { isAction, isComponent, isRecord, list, number, text } = Coerce

/**
 * The content components, ported from `rune-betterui` `components.js` (MIT): Text, Markdown, Rich, Code, DiffCard,
 * Quote, Notice, Badge, Status, Tags, KeyValue, Comparison, List/Item, Timeline/Event, Steps/Step, Avatar, Image,
 * Gallery, Carousel, Video, Link and Sources. Program text is drawn as nodes, never as HTML; media loads only from
 * `http(s)` (and `data:image/…` for pictures); a link copies its URL or replies its label and never navigates the page.
 */

const focusRing = { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' } as const
const hairlineAbove = { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } as const
const textBase = { margin: 0, minWidth: 0, overflowWrap: 'anywhere' } as const
const touch44 = { minHeight: '44px' } as const
const clampTwo = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '2', overflow: 'hidden' } as const

const noticeBase = {
  display: 'flex',
  gap: 1,
  minWidth: 0,
  paddingBlock: 1,
  paddingInline: 1.25,
  borderLeftWidth: '3px',
  borderLeftStyle: 'solid',
  borderRadius: 'sm',
} as const

const rowButton = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  width: '100%',
  minHeight: '40px',
  paddingBlock: 0.75,
  paddingInline: 0.5,
  borderWidth: 0,
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: focusRing,
  _disabled: { cursor: 'default', backgroundColor: 'transparent' },
  phone: touch44,
  touch: touch44,
} as const

const styles = {
  text: {
    title: css.class(textBase, { fontSize: 'lg', fontWeight: 'medium', lineHeight: 'tight', color: 'fg' }),
    heading: css.class(textBase, { fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug', color: 'fg' }),
    subtitle: css.class(textBase, { fontSize: 'sm', lineHeight: 'snug', color: 'fg-muted' }),
    body: css.class(textBase, { fontSize: 'base', lineHeight: 'base', color: 'fg' }),
    strong: css.class(textBase, { fontSize: 'base', fontWeight: 'medium', lineHeight: 'base', color: 'fg' }),
    muted: css.class(textBase, { fontSize: 'sm', lineHeight: 'base', color: 'fg-muted' }),
    caption: css.class(textBase, { fontSize: 'xs', lineHeight: 'snug', color: 'fg-muted' }),
    mono: css.class(textBase, { fontFamily: 'mono', fontSize: 'sm', lineHeight: 'code', color: 'fg' }),
    label: css.class(textBase, { fontSize: 'xs', fontWeight: 'medium', lineHeight: 'snug', color: 'fg-muted' }),
  },
  markdown: css.class({ minWidth: 0, fontSize: 'base', lineHeight: 'base', color: 'fg' }),
  rich: css.class(textBase, { fontSize: 'base', lineHeight: 'base', color: 'fg' }),
  code: css.class({ maxHeight: '28em', overflowY: 'auto', margin: 0 }),
  codeLang: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  codeTools: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: 'none' }),
  diffRowLine: css.class({ whiteSpace: 'pre' }),
  quote: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    paddingLeft: 1.5,
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border-strong',
    color: 'fg',
    fontSize: 'base',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
  }),
  quoteWho: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  notice: {
    success: css.class(noticeBase, { backgroundColor: 'success-subtle', borderLeftColor: 'success' }),
    warning: css.class(noticeBase, { backgroundColor: 'warning-subtle', borderLeftColor: 'warning' }),
    danger: css.class(noticeBase, { backgroundColor: 'danger-subtle', borderLeftColor: 'danger' }),
    info: css.class(noticeBase, { backgroundColor: 'info-subtle', borderLeftColor: 'info' }),
    neutral: css.class(noticeBase, { backgroundColor: 'bg-muted', borderLeftColor: 'border-strong' }),
    accent: css.class(noticeBase, { backgroundColor: 'accent-subtle', borderLeftColor: 'accent' }),
  } satisfies { readonly [tone in Tone]: string },
  noticeGlyph: css.class({ display: 'inline-flex', flex: 'none', paddingTop: 0.25 }),
  noticeText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, fontSize: 'sm', lineHeight: 'snug' }),
  noticeTitle: css.class({ fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  noticeBody: css.class({ color: 'fg-muted', overflowWrap: 'anywhere' }),
  status: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontSize: 'sm', color: 'fg' }),
  tags: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  rows: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, margin: 0, padding: 0, listStyleType: 'none', '& > * + *': hairlineAbove }),
  kvRow: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, minHeight: '32px', paddingBlock: 0.5, fontSize: 'sm' }),
  kvLabel: css.class({ margin: 0, color: 'fg-muted', minWidth: 0, overflowWrap: 'anywhere' }),
  kvValue: css.class({ margin: 0, color: 'fg', textAlign: 'right', fontVariantNumeric: 'tabular-nums', minWidth: 0, overflowWrap: 'anywhere' }),
  listBlock: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  listTitle: css.class(textBase, { fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  item: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: '40px', paddingBlock: 0.75, paddingInline: 0.5 }),
  itemButton: css.class(rowButton),
  itemFramed: css.class({ minWidth: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'md', paddingInline: 0.5 }),
  itemLead: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', color: 'fg-muted' }),
  itemThumb: css.class({ width: '32px', height: '32px', borderRadius: 'md', objectFit: 'cover', flex: 'none' }),
  itemText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  itemTitle: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  itemSubtitle: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  itemTrailing: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  chevron: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-subtle' }),
  // Each event's text keeps 12 px under it so the rail runs on to the next dot; the list gives the last one back.
  timeline: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyleType: 'none', minWidth: 0, $raw: { marginBottom: '-12px' } }),
  event: css.class({ display: 'flex', alignItems: 'stretch', gap: 1.25, minWidth: 0, '&:last-child [data-rail-line]': { visibility: 'hidden' } }),
  eventRail: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 'none', width: '12px', paddingTop: 0.75 }),
  eventLine: css.class({ flex: '1 1 auto', width: '1px', marginTop: 0.5, backgroundColor: 'border' }),
  eventText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 auto', paddingBottom: 1.5 }),
  eventHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1, fontSize: 'sm' }),
  eventTitle: css.class({ fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  eventTime: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  eventDetail: css.class({ fontSize: 'sm', color: 'fg-muted', overflowWrap: 'anywhere' }),
  steps: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyleType: 'none', minWidth: 0 }),
  step: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0 }),
  stepMarker: {
    done: css.class({
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: 'none',
      width: '22px',
      height: '22px',
      borderRadius: 'full',
      backgroundColor: 'success-subtle',
      color: 'success-ink',
    }),
    now: css.class({
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: 'none',
      width: '22px',
      height: '22px',
      borderRadius: 'full',
      backgroundColor: 'fg',
      color: 'bg',
      fontSize: '2xs',
      fontWeight: 'medium',
    }),
    next: css.class({
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: 'none',
      width: '22px',
      height: '22px',
      borderRadius: 'full',
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border-strong',
      color: 'fg-muted',
      fontSize: '2xs',
      fontVariantNumeric: 'tabular-nums',
    }),
  },
  stepText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, paddingTop: 0.25 }),
  stepTitle: {
    done: css.class({ fontSize: 'sm', color: 'fg-muted', overflowWrap: 'anywhere' }),
    now: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
    next: css.class({ fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  },
  avatarRow: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  avatarImage: css.class({ width: '28px', height: '28px', borderRadius: 'full', objectFit: 'cover', flex: 'none' }),
  figure: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, minWidth: 0 }),
  caption: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  mediaButton: css.class({
    display: 'block',
    width: '100%',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    cursor: 'zoom-in',
    overflow: 'hidden',
    _focusVisible: focusRing,
    '&[aria-pressed="true"]': { cursor: 'zoom-out' },
  }),
  image: css.class({ display: 'block', width: '100%', maxHeight: '320px', objectFit: 'cover' }),
  imageBig: css.class({ display: 'block', width: '100%', height: 'auto', objectFit: 'contain' }),
  gallery: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  galleryGrid: [
    css.class({ display: 'grid', gap: 0.75, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }),
    css.class({ display: 'grid', gap: 0.75, gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }),
    css.class({ display: 'grid', gap: 0.75, gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', phone: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }),
  ] as const,
  tile: css.class({
    display: 'block',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    overflow: 'hidden',
    cursor: 'pointer',
    aspectRatio: '1 / 1',
    _focusVisible: focusRing,
    '&[aria-pressed="true"]': { borderColor: 'fg' },
  }),
  tileImage: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }),
  carousel: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  carouselTitle: css.class(textBase, { fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  carouselStage: css.class({ display: 'block', width: '100%', maxHeight: '360px', objectFit: 'contain', borderRadius: 'md', backgroundColor: 'bg-muted' }),
  carouselBar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  dots: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 0.25, minWidth: 0 }),
  dot: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    color: 'border-strong',
    _focusVisible: focusRing,
    '&[aria-current="true"]': { color: 'fg' },
    '&::before': { content: '""', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'currentColor' },
    phone: { width: '32px', height: '44px' },
    touch: { width: '32px', height: '44px' },
  }),
  counter: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', textAlign: 'center' }),
  video: css.class({ display: 'block', width: '100%', maxHeight: '360px', borderRadius: 'md', backgroundColor: 'bg-muted' }),
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: '100%',
    minHeight: '28px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { textDecorationLine: 'underline', textDecorationStyle: 'dotted' },
    _focusVisible: focusRing,
    _disabled: { cursor: 'default', color: 'fg-muted', textDecorationLine: 'none' },
    phone: touch44,
    touch: touch44,
  }),
  linkHost: css.class({ fontSize: 'xs', fontWeight: 'normal', color: 'fg-muted' }),
  sourceIndex: css.class({ flex: 'none', minWidth: '18px', fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', textAlign: 'right' }),
  sourceExtract: css.class(clampTwo, { fontSize: 'xs', color: 'fg-muted' }),
}

const toneGlyph = {
  success: iconMasks.circleCheck,
  warning: iconMasks.alert,
  danger: iconMasks.alert,
  info: null,
  neutral: null,
  accent: null,
} satisfies { readonly [tone in Tone]: string | null }

const textOrNull = (value: Value | undefined): string | null => {
  const t = text(value)
  return t === '' ? null : t
}

/** A component's arguments, a list's items, or a map's fields by key: the parts a row is read from. */
const partsOf = (item: Value, keys: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<Value | undefined> => {
  if (isComponent(item)) return item.args
  if (isList(item)) return item
  if (isRecord(item)) return keys.map(names => field(item, ...names))
  return [item]
}

// --- text ---------------------------------------------------------------------------------------------------------

type TextVariant = keyof typeof styles.text

const textVariants: ReadonlyArray<TextVariant> = ['title', 'heading', 'subtitle', 'body', 'strong', 'muted', 'caption', 'mono', 'label']

const textVariant = (value: Value | undefined): TextVariant => {
  const word = text(value).trim().toLowerCase()
  if (word === 'eyebrow') return 'label'
  if (word === 'small') return 'caption'
  if (word === 'code') return 'mono'
  if (word === 'bold') return 'strong'
  return textVariants.find(variant => variant === word) ?? 'body'
}

/** `Text(value, variant?)`: title, heading, subtitle, body, strong, muted, caption, mono, label (eyebrow). */
const Text = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const variant = textVariant(args[1])
  const content: ReadonlyArray<Child<M>> = isComponent(args[0]) ? ctx.render(args[0], '0') : [text(args[0])]
  if (content.every(part => part === '')) return null
  if (variant === 'title' || variant === 'heading')
    return h.div
      .attr('role', 'heading')
      .attr('aria-level', variant === 'title' ? '3' : '4')
      .class(styles.text[variant])
      .attr('data-betterui-text', variant)
      .children(...content)
  return h.p
    .class(styles.text[variant])
    .attr('data-betterui-text', variant)
    .children(...content)
}

const Markdown = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const source = text(args[0])
  if (source.trim() === '') return null
  const { h } = ctx
  // SAFETY: a fenced block's highlighting is a mount the card's island runs with no service of its own; the seam's
  // `View.Content<M>` only has no slot for the requirement the helper's types leave open.
  const blocks = markdownNodes(h, source, { token: () => null, image: (_, label) => label, key: ctx.path }) as ReadonlyArray<Child<M>>
  return h.div.class(styles.markdown, prose).children(...blocks)
}

/** `Rich(segments)`: `"text"`, `["text", "bold", "danger", 18, "https://…"]` or `{text, bold, italic, mono, href, color, size}`. */
const Rich = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const first = args[0]
  const segments = args.length === 1 && isList(first) ? first : args
  const nodes = richNodes(ctx, segments)
  return nodes.length === 0 ? null : ctx.h.p.class(styles.rich).children(...nodes)
}

// --- code and diff ------------------------------------------------------------------------------------------------

const copyButton = <M>(ctx: RenderContext<M>, value: string, label: string) =>
  Button(ctx.h, { props: { type: 'button' }, onPress: ctx.copy(value) })
    .class(buttonClasses.ghostXs)
    .attr('aria-label', label)
    .attr('data-betterui-copy', '')
    .children(ctx.h.span.class(iconMasks.copy).attr('aria-hidden', 'true'), 'Copy')

/** `Code(content, lang?)`: a code block with its language and Copy; long code scrolls inside its frame. */
const Code = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const code = text(args[0]).replace(/\n+$/u, '')
  if (code === '') return null
  const lang = text(args[1]).trim()
  return h.div
    .class(codeFrame)
    .attr('data-betterui-code', lang)
    .children(
      h.div.class(codeBar).children(h.span.class(styles.codeLang).children(lang === '' ? 'code' : lang), copyButton(ctx, code, 'Copy code')),
      h.pre.class(codeBlock, styles.code).children(h.code.children(code)),
    )
}

/** `DiffCard(file, before, after)`: the change as removed and added rows, its counts, and Copy for the unified diff. */
const DiffCard = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const file = text(args[0]) || 'file'
  const before = text(args[1])
  const after = text(args[2])
  if (before === '' && after === '') return null
  const lines = diffLines(before, after)
  const added = lines.filter(line => line.kind === 'added').length
  const removed = lines.filter(line => line.kind === 'removed').length
  const row = { same: diffRow.context, removed: diffRow.del, added: diffRow.add } as const
  const prefix = { same: ' ', removed: '-', added: '+' } as const
  return h.div
    .class(codeFrame)
    .attr('data-betterui-diff', file)
    .children(
      h.div
        .class(codeBar)
        .children(
          h.span.class(styles.codeLang).children(file),
          h.span
            .class(styles.codeTools)
            .children(
              badge(h, `+${String(added)}`, 'success'),
              badge(h, `-${String(removed)}`, 'danger'),
              copyButton(ctx, unifiedDiff(file, before, after), 'Copy diff'),
            ),
        ),
      h.pre.class(diffBlock, styles.code).children(
        h.code.children(
          ...lines.map(line =>
            h.span
              .class(row[line.kind])
              .attr('data-diff', line.kind)
              .children(`${prefix[line.kind]}${line.text === '' ? ' ' : line.text}`),
          ),
        ),
      ),
    )
}

// --- quote, notice, badge, status, tags ---------------------------------------------------------------------------

const Quote = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const body = text(args[0])
  if (body === '') return null
  const who = text(args[1])
  return h.blockquote.class(styles.quote).children(h.p.children(body), who !== '' && h.footer.class(styles.quoteWho).children(`— ${who}`))
}

/** `Notice(title, body?, tone?)`: a note in a tone (info by default); `Notice(title, "warning")` takes the tone. */
const Notice = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const title = text(args[0])
  const toneOnly = args.length === 2 && toneOf(args[1]) !== null
  const body: Value | undefined = toneOnly ? undefined : args[1]
  const tone = (toneOnly ? toneOf(args[1]) : toneOf(args[2])) ?? 'info'
  const bodyNodes = body === undefined ? [] : isComponent(body) || Array.isArray(body) ? ctx.render(body, '1') : [text(body)].filter(part => part !== '')
  if (title === '' && bodyNodes.length === 0) return null
  const glyph = toneGlyph[tone]
  return h.div
    .class(styles.notice[tone])
    .attr('role', tone === 'danger' ? 'alert' : 'note')
    .attr('data-tone', tone)
    .children(
      glyph !== null && h.span.class(styles.noticeGlyph, inkClass[tone]).children(h.span.class(glyph).attr('aria-hidden', 'true')),
      h.div
        .class(styles.noticeText)
        .children(
          title !== '' && h.span.class(styles.noticeTitle).children(title),
          bodyNodes.length > 0 && h.div.class(styles.noticeBody).children(...bodyNodes),
        ),
    )
}

const Badge = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const label = text(args[0])
  if (label === '') return null
  return badge(ctx.h, label, toneOf(args[1]) ?? toneOf(label) ?? 'neutral')
}

const working = /work|run|build|deploy|load|sync|progress/iu

/** `Status(text, tone?)`: a dot and its words; the dot's tone comes from `tone`, then the words themselves. */
const Status = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const label = text(args[0])
  if (label === '') return null
  const busy = working.test(label)
  const tone = toneOf(args[1]) ?? toneOf(label) ?? (busy ? 'info' : 'neutral')
  return h.span
    .class(styles.status)
    .attr('data-tone', tone)
    .attr('data-state', busy ? 'working' : undefined)
    .children(h.span.class(dotClass[tone]).attr('aria-hidden', 'true'), label)
}

const Tags = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const tone = toneOf(args[1])
  const items = list(args[0]).flatMap((item, index): ReadonlyArray<Child<M>> => {
    if (isComponent(item)) return ctx.render(item, `0/${String(index)}`)
    const label = text(item)
    return label === '' ? [] : [badge(h, label, tone ?? toneOf(label) ?? 'neutral')]
  })
  return items.length === 0
    ? null
    : h.div
        .class(styles.tags)
        .attr('role', 'list')
        .children(...items.map(item => h.span.attr('role', 'listitem').children(item)))
}

// --- key/value ----------------------------------------------------------------------------------------------------

type Pair = { readonly label: string; readonly value: Value | undefined; readonly tone: Tone | null }

const kvRows = <M>(ctx: RenderContext<M>, pairs: ReadonlyArray<Pair>, key: string): Drawn<M> => {
  const { h } = ctx
  const rows = pairs.filter(pair => pair.label !== '')
  if (rows.length === 0) return null
  return h.dl.class(styles.rows).children(
    ...rows.map((pair, index) => {
      const value: ReadonlyArray<Child<M>> = isComponent(pair.value)
        ? ctx.render(pair.value, `${key}/${String(index)}`)
        : pair.tone !== null
          ? [badge(h, text(pair.value), pair.tone)]
          : [text(pair.value)]
      return h.div.class(styles.kvRow).children(h.dt.class(styles.kvLabel).children(pair.label), h.dd.class(styles.kvValue).children(...value))
    }),
  )
}

/** `KeyValue(rows)`: `[label, value, tone?]`, `{label|key|name, value, tone}` or a map; a toned value is a badge. */
const KeyValue = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const source = args[0]
  const items = list(source)
  const structured =
    items.length > 0 && items.every(item => Array.isArray(item) || (isRecord(item) && !isComponent(item) && field(item, 'label', 'key', 'name') !== undefined))
  const pairs: ReadonlyArray<Pair> = structured
    ? items.map(item => {
        const [label, value, tone] = partsOf(item, [['label', 'key', 'name'], ['value'], ['tone']])
        return { label: text(label), value, tone: toneOf(tone) }
      })
    : pairsOf(source).map(([label, value]) => ({ label, value, tone: null }))
  return kvRows(ctx, pairs, '0')
}

const Comparison = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> =>
  kvRows(
    ctx,
    pairsOf(args[0]).map(([label, value]) => ({ label, value, tone: null })),
    '0',
  )

// --- list and item ------------------------------------------------------------------------------------------------

const itemKeys = [
  ['title', 'label', 'name'],
  ['subtitle', 'description', 'detail'],
  ['trailing', 'value', 'meta'],
  ['lead', 'icon', 'avatar', 'image'],
  ['action'],
]

const leadOf = <M>(ctx: RenderContext<M>, lead: Value | undefined): Child<M> | null => {
  const { h } = ctx
  if (typeof lead !== 'string' || lead.trim() === '') return null
  const glyph = icon(h, lead)
  if (glyph !== null) return h.span.class(styles.itemLead).children(glyph)
  const url = imageUrl(lead)
  if (url !== null) return h.img.class(styles.itemThumb).attr('src', url).attr('alt', '').attr('loading', 'lazy')
  if (/^[a-z][a-z0-9+.-]*:/iu.test(lead.trim())) return null
  if (/[A-Z]|\s/u.test(lead)) return avatarBadge(h, lead)
  return null
}

/** One row: lead (icon, picture or initials), title and subtitle, trailing badge or text; with an action, a button. */
const itemRow = <M>(ctx: RenderContext<M>, parts: ReadonlyArray<Value | undefined>, key: string, framed: boolean): Child<M> | null => {
  const { h } = ctx
  const [titleValue, subtitleValue, trailingValue, leadValue, actionValue] = parts
  const title = text(titleValue)
  if (title === '') return null
  const subtitle = textOrNull(subtitleValue)
  const trailingTone = toneOf(trailingValue)
  const trailing: ReadonlyArray<Child<M>> = isComponent(trailingValue)
    ? ctx.render(trailingValue, `${key}/2`)
    : trailingTone !== null
      ? [badge(h, text(trailingValue), trailingTone)]
      : [text(trailingValue)].filter(part => part !== '')
  const lead = leadOf(ctx, leadValue)
  const action: ActionValue | null = isAction(actionValue) ? actionValue : null
  const content = [
    lead,
    h.span
      .class(styles.itemText)
      .children(h.span.class(styles.itemTitle).children(title), subtitle !== null && h.span.class(styles.itemSubtitle).children(subtitle)),
    trailing.length > 0 && h.span.class(styles.itemTrailing).children(...trailing),
    action !== null && h.span.class(styles.chevron).children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
  ]
  const row =
    action === null
      ? h.div.class(styles.item).children(...content)
      : Button(h, { props: { type: 'button', disabled: ctx.locked }, onPress: ctx.act({ action, label: title }) })
          .class(styles.itemButton)
          .attr('aria-label', subtitle === null ? title : `${title}, ${subtitle}`)
          .children(...content)
  return framed ? h.div.class(styles.itemFramed).children(row) : row
}

/** `List(title?, items)`: rows between hairlines; an item is `Item(…)`, `[title, subtitle, trailing, lead, action]` or text. */
const List = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const title = typeof args[0] === 'string' && args.length > 1 ? args[0] : null
  const source = title === null ? args[0] : args[1]
  const items = list(source).flatMap((item, index) => {
    const key = `${title === null ? '0' : '1'}/${String(index)}`
    if (isComponent(item) && item.name !== 'Item') return ctx.render(item, key).map(node => h.li.children(node))
    const row = itemRow(ctx, partsOf(item, itemKeys), key, false)
    return row === null ? [] : [h.li.children(row)]
  })
  if (items.length === 0) return null
  return h.div.class(styles.listBlock).children(title !== null && h.div.class(styles.listTitle).children(title), h.ul.class(styles.rows).children(...items))
}

const Item = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => itemRow(ctx, args, 'item', true)

// --- timeline and steps -------------------------------------------------------------------------------------------

/** `Timeline(events)`: `Event(title, time?, detail?, tone?)`, `[title, time, detail, tone]` or text, on a rail. */
const Timeline = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const events = list(args[0]).flatMap((item, index) => {
    const [titleValue, time, detail, toneValue] = partsOf(item, [
      ['title', 'label', 'name'],
      ['time', 'date', 'when'],
      ['detail', 'description', 'body'],
      ['tone', 'status'],
    ])
    const title = text(titleValue)
    if (title === '') return []
    const tone = toneOf(toneValue)
    const detailNodes = isComponent(detail) ? ctx.render(detail, `0/${String(index)}/2`) : [text(detail)].filter(part => part !== '')
    return [
      h.li
        .class(styles.event)
        .attr('data-tone', tone ?? undefined)
        .children(
          h.span
            .class(styles.eventRail)
            .attr('aria-hidden', 'true')
            .children(h.span.class(tone === null ? dotClass.hollow : dotClass[tone]), h.span.class(styles.eventLine).attr('data-rail-line', '')),
          h.div
            .class(styles.eventText)
            .children(
              h.div
                .class(styles.eventHead)
                .children(h.span.class(styles.eventTitle).children(title), textOrNull(time) !== null && h.span.class(styles.eventTime).children(text(time))),
              detailNodes.length > 0 && h.div.class(styles.eventDetail).children(...detailNodes),
            ),
        ),
    ]
  })
  return events.length === 0 ? null : h.ol.class(styles.timeline).children(...events)
}

const Event = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => Timeline(ctx, [[{ _tag: 'Component', name: 'Event', args }]])

/** `Steps(items, current = 0)`: steps before `current` done, `current` now, the rest next. */
const Steps = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const current = args[1] === undefined ? 0 : Math.round(number(args[1]))
  const steps = list(args[0]).flatMap((item, index) => {
    const [titleValue, description] = partsOf(item, [
      ['title', 'label', 'name'],
      ['description', 'detail', 'subtitle'],
    ])
    const title = text(titleValue)
    if (title === '') return []
    const state = index < current ? 'done' : index === current ? 'now' : 'next'
    return [
      h.li
        .class(styles.step)
        .attr('data-state', state)
        .attr('aria-current', state === 'now' ? 'step' : undefined)
        .children(
          h.span
            .class(styles.stepMarker[state])
            .attr('aria-hidden', 'true')
            .children(state === 'done' ? h.span.class(iconMasks.check) : String(index + 1)),
          h.span
            .class(styles.stepText)
            .children(
              h.span.class(styles.stepTitle[state]).children(title),
              textOrNull(description) !== null && h.span.class(styles.itemSubtitle).children(text(description)),
            ),
        ),
    ]
  })
  return steps.length === 0 ? null : h.ol.class(styles.steps).children(...steps)
}

const Step = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => Steps(ctx, [[[args[0] ?? null, args[1] ?? null]]])

// --- people and media ---------------------------------------------------------------------------------------------

/** `Avatar(name, subtitle?, src?)`: initials in the name's identity colour, or the picture when `src` is safe. */
const Avatar = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const name = text(args[0])
  if (name === '') return null
  const subtitle = textOrNull(args[1])
  const src = imageUrl(args[2])
  const face = src === null ? avatarBadge(h, name) : h.img.class(styles.avatarImage).attr('src', src).attr('alt', '').attr('loading', 'lazy')
  return h.span
    .class(styles.avatarRow)
    .attr('aria-label', subtitle === null ? name : undefined)
    .attr('role', subtitle === null ? 'img' : undefined)
    .children(
      face,
      subtitle !== null &&
        h.span.class(styles.itemText).children(h.span.class(styles.itemTitle).children(name), h.span.class(styles.itemSubtitle).children(subtitle)),
    )
}

/** `Image(src, caption?)`: a picture from `http(s)` or `data:image/…`; pressing it shows it whole. */
const Image = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const src = imageUrl(args[0])
  if (src === null) return null
  const caption = textOrNull(args[1])
  const key = `${ctx.path}:big`
  const big = ctx.ui(key) === true
  return h.figure.class(styles.figure).children(
    Button(h, { props: { type: 'button' }, onPress: ctx.setUi(key, !big) })
      .class(styles.mediaButton)
      .attr('aria-pressed', big ? 'true' : 'false')
      .attr('aria-label', big ? `Shrink ${caption ?? 'image'}` : `Enlarge ${caption ?? 'image'}`)
      .children(
        h.img
          .class(big ? styles.imageBig : styles.image)
          .attr('src', src)
          .attr('alt', caption ?? '')
          .attr('loading', 'lazy'),
      ),
    caption !== null && h.figcaption.class(styles.caption).children(caption),
  )
}

type Picture = { readonly src: string; readonly caption: string | null }

const picturesOf = (value: Value | undefined): ReadonlyArray<Picture> =>
  list(value).flatMap(item => {
    const [src, caption] = partsOf(item, [
      ['src', 'url', 'image'],
      ['caption', 'label', 'alt', 'title'],
    ])
    const url = imageUrl(src)
    return url === null ? [] : [{ src: url, caption: textOrNull(caption) }]
  })

/** `Gallery(pictures, cols?)`: tiles in 2–4 columns; pressing one shows it large above the grid. */
const Gallery = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const pictures = picturesOf(args[0])
  if (pictures.length === 0) return null
  const columns = Math.min(4, Math.max(2, args[1] === undefined ? (pictures.length >= 6 ? 3 : 2) : Math.round(number(args[1])) || 2))
  const key = `${ctx.path}:open`
  const openValue = ctx.ui(key)
  const open = typeof openValue === 'number' && pictures[openValue] !== undefined ? openValue : null
  const shown = open === null ? undefined : pictures[open]
  return h.div.class(styles.gallery).children(
    shown !== undefined &&
      h.figure
        .class(styles.figure)
        .attr('data-betterui-gallery-open', String(open))
        .children(
          h.img
            .class(styles.imageBig)
            .attr('src', shown.src)
            .attr('alt', shown.caption ?? ''),
          shown.caption !== null && h.figcaption.class(styles.caption).children(shown.caption),
        ),
    h.div.class(styles.galleryGrid[columns - 2] ?? null).children(
      ...pictures.map((picture, index) =>
        Button(h, { props: { type: 'button' }, onPress: ctx.setUi(key, open === index ? null : index) })
          .class(styles.tile)
          .attr('aria-pressed', open === index ? 'true' : 'false')
          .attr('aria-label', picture.caption ?? `Image ${String(index + 1)}`)
          .children(h.img.class(styles.tileImage).attr('src', picture.src).attr('alt', '').attr('loading', 'lazy')),
      ),
    ),
  )
}

/** `Carousel(pictures, title?)` or `Carousel(title, pictures)`: one picture at a time with previous, next and dots. */
const Carousel = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const titleFirst = typeof args[0] === 'string' && args.length > 1
  const pictures = picturesOf(titleFirst ? args[1] : args[0])
  if (pictures.length === 0) return null
  const title = textOrNull(titleFirst ? args[0] : args[1])
  const key = `${ctx.path}:i`
  const raw = ctx.ui(key)
  const at = Math.min(pictures.length - 1, Math.max(0, typeof raw === 'number' ? raw : 0))
  const picture = pictures[at] ?? pictures[0]
  if (picture === undefined) return null
  const total = pictures.length
  const step = (to: number, glyph: string, label: string) =>
    Button(h, { props: { type: 'button', disabled: to < 0 || to >= total }, onPress: ctx.setUi(key, to) })
      .class(buttonClasses.iconSm)
      .attr('aria-label', label)
      .children(h.span.class(glyph).attr('aria-hidden', 'true'))
  return h.section
    .class(styles.carousel)
    .attr('aria-roledescription', 'carousel')
    .attr('aria-label', title ?? 'Pictures')
    .children(
      title !== null && h.div.class(styles.carouselTitle).children(title),
      h.figure
        .class(styles.figure)
        .attr('aria-label', `${String(at + 1)} of ${String(total)}`)
        .children(
          h.img
            .class(styles.carouselStage)
            .attr('src', picture.src)
            .attr('alt', picture.caption ?? ''),
          picture.caption !== null && h.figcaption.class(styles.caption).children(picture.caption),
        ),
      total > 1 &&
        h.div.class(styles.carouselBar).children(
          step(at - 1, iconMasks.arrowLeft, 'Previous'),
          h.div.class(styles.dots).children(
            ...pictures.map((_, index) =>
              Button(h, { props: { type: 'button' }, onPress: ctx.setUi(key, index) })
                .class(styles.dot)
                .attr('aria-label', `Show ${String(index + 1)} of ${String(total)}`)
                .attr('aria-current', index === at ? 'true' : undefined),
            ),
          ),
          step(at + 1, iconMasks.arrowRight, 'Next'),
        ),
      h.div
        .class(styles.counter)
        .attr('aria-live', 'polite')
        .children(`${String(at + 1)} / ${String(total)}`),
    )
}

/** `Video(src, title?, {poster, muted, loop})`: an `http(s)` video with the browser's controls, muted unless told. */
const Video = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const src = httpUrl(args[0])
  if (src === null) return null
  const options = isRecord(args[1]) && !isComponent(args[1]) ? args[1] : isRecord(args[2]) && !isComponent(args[2]) ? args[2] : {}
  const title = typeof args[1] === 'string' ? textOrNull(args[1]) : null
  const poster = imageUrl(field(options, 'poster'))
  const muted = field(options, 'muted') !== false
  const loop = field(options, 'loop') === true
  return h.figure.class(styles.figure).children(
    title !== null && h.div.class(styles.carouselTitle).children(title),
    h.video
      .class(styles.video)
      .attr('src', src)
      .attr('controls', '')
      .attr('playsinline', '')
      .attr('preload', 'metadata')
      .attr('muted', muted ? '' : undefined)
      .attr('loop', loop ? '' : undefined)
      .attr('poster', poster ?? undefined)
      .attr('aria-label', title ?? 'Video'),
  )
}

// --- links and sources --------------------------------------------------------------------------------------------

/** `Link(label, url?)`: an `http(s)` URL is copied; anything else replies the label. The page never navigates. */
const Link = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const label = text(args[0])
  if (label === '') return null
  const action = isAction(args[1]) ? args[1] : null
  const url = action === null ? httpUrl(args[1] ?? args[0]) : null
  if (url !== null)
    return Button(h, { props: { type: 'button' }, onPress: ctx.copy(url) })
      .class(styles.link)
      .attr('title', `Copy ${url}`)
      .attr('aria-label', label === url ? `Copy ${hostOf(url)} link` : `${label}, copy ${hostOf(url)} link`)
      .attr('data-betterui-link', url)
      .children(h.span.class(iconMasks.link).attr('aria-hidden', 'true'), label, label !== url && h.span.class(styles.linkHost).children(hostOf(url)))
  return Button(h, { props: { type: 'button', disabled: ctx.locked }, onPress: ctx.act({ action, fallback: label, label }) })
    .class(styles.link)
    .children(label)
}

/** `Sources(title?, sources)`: numbered rows with their host and extract; a press copies the URL or replies the title. */
const Sources = <M>(ctx: RenderContext<M>, args: ReadonlyArray<Value>): Drawn<M> => {
  const { h } = ctx
  const title = typeof args[0] === 'string' && args.length > 1 ? args[0] : null
  const rows = list(title === null ? args[0] : args[1]).flatMap(item => {
    const [titleValue, urlValue, extractValue] =
      typeof item === 'string'
        ? httpUrl(item) !== null
          ? [hostOf(item), item, null]
          : [item, null, null]
        : partsOf(item, [
            ['title', 'label', 'name'],
            ['url', 'href'],
            ['excerpt', 'snippet', 'description', 'summary', 'extract'],
          ])
    const url = httpUrl(urlValue)
    const label = text(titleValue) || (url === null ? '' : hostOf(url))
    return label === '' ? [] : [{ label, url, extract: textOrNull(extractValue) }]
  })
  if (rows.length === 0) return null
  return h.div.class(styles.listBlock).children(
    title !== null && h.div.class(styles.listTitle).children(title),
    h.ol.class(styles.rows).children(
      ...rows.map((row, index) =>
        h.li.children(
          Button(h, {
            props: { type: 'button', disabled: row.url === null && ctx.locked },
            onPress: row.url === null ? ctx.act({ action: null, fallback: row.label, label: row.label }) : ctx.copy(row.url),
          })
            .class(styles.itemButton)
            .attr('data-betterui-source', row.url ?? row.label)
            .attr('aria-label', row.url === null ? `${String(index + 1)}. ${row.label}` : `${String(index + 1)}. ${row.label}, copy ${hostOf(row.url)} link`)
            .children(
              h.span.class(styles.sourceIndex).children(String(index + 1)),
              h.span
                .class(styles.itemText)
                .children(
                  h.span.class(styles.itemTitle).children(row.label),
                  row.url !== null && h.span.class(styles.itemSubtitle).children(hostOf(row.url)),
                  row.extract !== null && h.span.class(styles.sourceExtract).children(row.extract),
                ),
              row.url !== null && h.span.class(styles.chevron).children(h.span.class(iconMasks.copy).attr('aria-hidden', 'true')),
            ),
        ),
      ),
    ),
  )
}

export const contentRenderers: Renderers = {
  Text,
  Markdown,
  Rich,
  Code,
  DiffCard,
  Quote,
  Notice,
  Badge,
  Status,
  Tags,
  KeyValue,
  Comparison,
  List,
  Item,
  Timeline,
  Event,
  Steps,
  Step,
  Avatar,
  Image,
  Gallery,
  Carousel,
  Video,
  Link,
  Sources,
}
