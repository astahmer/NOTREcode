import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { Menu } from '@notrecode/web-plugin/menu'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Match, Option, Schema, Stream } from 'effect'
import { ThreadNotice as NoticePayload } from '../notice-data.ts'

/**
 * A notice from another thread (`timeline.part:thread-notify.notice`), drawn as one quiet row instead of the text the
 * agent reads: the target's state, its title as a link, what happened, the age, and the quote of the latest notice.
 * Consecutive notices from one thread fold into one row with a count that lists the earlier ones newest first. The menu
 * opens the thread or stops the subscription. The row reads only the typed data; a part it cannot decode keeps the
 * message's text in a plain pre-wrap block.
 */

type Payload = typeof NoticePayload.Type

const StoredPart = Schema.Struct({
  messageId: Schema.String,
  at: Schema.Number,
  data: Schema.String,
  text: Schema.optionalKey(Schema.String),
})
const decodeStoredParts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredPart)))
const decodeNotice = Schema.decodeUnknownOption(Schema.fromJsonString(NoticePayload))

const NoticeEntry = Schema.Struct({
  messageId: Schema.String,
  at: Schema.Number,
  notice: Schema.NullOr(NoticePayload),
  text: Schema.String,
})
type NoticeEntry = typeof NoticeEntry.Type
const ThreadNoticeProps = Schema.Struct({ parts: Schema.optionalKey(Schema.String) })

const entryOf = (part: { readonly messageId: string; readonly at: number; readonly data: string; readonly text: string }): NoticeEntry => ({
  messageId: part.messageId,
  at: part.at,
  notice: Option.getOrElse(decodeNotice(part.data), () => null),
  text: part.text,
})

/** The entry a single notice stands for, from the single part in its slot's params. */
export const entriesFromParams = (params: Readonly<Record<string, string>>): ReadonlyArray<NoticeEntry> => [
  entryOf({
    messageId: params['messageId'] ?? '',
    at: Number(params['at'] ?? '0'),
    data: params['data'] ?? '',
    text: params['text'] ?? '',
  }),
]

/** The entries a grouped notice stands for, from its `parts` prop: a broken prop keeps the single entry. */
export const entriesFromParts = (parts: string, fallback: ReadonlyArray<NoticeEntry>): ReadonlyArray<NoticeEntry> => {
  const decoded = decodeStoredParts(parts)
  if (Option.isNone(decoded)) return fallback
  const fallbackText = fallback[0]?.text ?? ''
  return decoded.value.map(part => entryOf({ ...part, text: part.text ?? fallbackText }))
}

export const ThreadNoticeMessage = UiSchema.TaggedEnum({
  Loaded: { entries: Schema.Array(NoticeEntry), now: Schema.Number },
  Tick: { now: Schema.Number },
  OpenedThread: { target: Schema.String, title: Schema.String, intent: Schema.Literals(['current', 'newTab', 'split']) },
  MenuToggled: { key: Schema.String, open: Schema.Boolean },
  MenuPicked: { key: Schema.String, value: Schema.String, target: Schema.String, subscriber: Schema.String, title: Schema.String },
  ToggledFold: { key: Schema.String },
  ToggledQuote: { key: Schema.String },
})

/** The part this notice stands for, from the slot's params: decoded once, at mount. */
export class ReadNotices extends Command.Service<ReadNotices>()('thread-notice/Read', { args: {}, success: ThreadNoticeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.map(Clock.currentTimeMillis, now => ThreadNoticeMessage.Loaded({ entries: entriesFromParams(params), now }))
    }),
  )
}

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  notice: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, color: 'fg', fontSize: 'sm' }),
  line: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.75,
    minWidth: 0,
    minHeight: '28px',
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  iconBox: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '28px',
    touch: { height: '44px' },
    phone: { height: '44px' },
  }),
  quietIcon: css.class({ color: 'fg-subtle' }),
  danger: css.class({ color: 'danger-ink' }),
  middle: css.class({
    display: 'flex',
    flex: '1 1 0%',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 0.75,
    rowGap: 0.25,
    minWidth: 0,
  }),
  meta: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  title: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: '0 1 auto',
    maxWidth: '100%',
    minWidth: 0,
    minHeight: '28px',
    color: 'fg',
    fontWeight: 'medium',
    textDecoration: 'none',
    cursor: 'pointer',
    borderRadius: 'sm',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  titleText: css.class({ flex: '0 1 auto', minWidth: 0 }),
  words: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'sm' }),
  count: css.class({
    flex: 'none',
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: {
      minHeight: 0,
      paddingBlock: 0,
      position: 'relative',
      '&::after': { content: '""', position: 'absolute', top: '-2px', left: '-4px', right: '-4px', height: '44px' },
    },
    phone: {
      minHeight: 0,
      paddingBlock: 0,
      position: 'relative',
      '&::after': { content: '""', position: 'absolute', top: '-2px', left: '-4px', right: '-4px', height: '44px' },
    },
  }),
  age: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  menuWrap: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center' }),
  menuIcon: css.class({ flex: 'none', color: 'fg-muted' }),
  menuButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
  quote: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, marginLeft: 2, paddingLeft: 0.75 }),
  reason: css.class({ color: 'danger-ink', fontSize: 'sm' }),
  reasonOpen: css.class({ color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  quoteText: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  clamped: css.class({
    display: '-webkit-box',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' },
  }),
  openLink: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    alignItems: 'center',
    minHeight: '28px',
    paddingInline: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    textDecoration: 'underline',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  toggle: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    alignItems: 'center',
    minHeight: '28px',
    paddingInline: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  earlier: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  earlierLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  raw: css.class({ margin: 0, padding: 0, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
}

interface StateView {
  readonly state: string
  readonly words: string
  readonly icon: string
  readonly danger: boolean
}

const stateOf = (notice: Payload): StateView =>
  Match.valueTags(notice, {
    Turn: notice => {
      switch (notice.status) {
        case 'completed':
          return { state: 'completed', words: 'finished', icon: iconMasks.circleCheck, danger: false }
        case 'failed':
          return { state: 'failed', words: 'failed', icon: iconMasks.alert, danger: true }
        case 'cancelled':
          return { state: 'cancelled', words: 'was stopped', icon: iconMasks.stop, danger: false }
        default:
          return { state: notice.status, words: `ended (${notice.status})`, icon: iconMasks.clock, danger: false }
      }
    },
    Question: () => ({ state: 'question', words: 'asked a question', icon: iconMasks.chat, danger: false }),
    Goal: notice => {
      switch (notice.phase) {
        case 'complete':
          return { state: 'complete', words: 'reached its goal', icon: iconMasks.circleCheck, danger: false }
        case 'blocked':
          return { state: 'blocked', words: 'is blocked on its goal', icon: iconMasks.alert, danger: true }
        case 'paused':
          return { state: 'paused', words: 'paused its goal', icon: iconMasks.pause, danger: false }
        default:
          return { state: notice.phase, words: `goal ${notice.phase}`, icon: iconMasks.clock, danger: false }
      }
    },
  })

interface QuoteView {
  readonly reason: string | null
  readonly body: string
  readonly cut: boolean
}

const quoteOf = (notice: Payload): QuoteView =>
  Match.valueTags(notice, {
    Turn: notice => ({
      reason: notice.reason === null || notice.reason.trim() === '' ? null : notice.reason,
      body: notice.answer === null ? 'Ended without an answer.' : notice.answer.text,
      cut: notice.answer?.cut === true,
    }),
    Question: notice => ({
      reason: null,
      body: notice.questions.map(each => (each.choices.length === 0 ? each.question : `${each.question}\n${each.choices.join(', ')}`)).join('\n'),
      cut: false,
    }),
    Goal: notice => ({
      reason: null,
      body: [notice.objective, ...(notice.detail === null ? [] : [notice.detail.text])].join('\n'),
      cut: notice.detail?.cut === true,
    }),
  })

const stripLine = (line: string) =>
  line
    .trim()
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/u, '')

const isFenceLine = (line: string) => line.trim().startsWith('```')

const plainQuote = (text: string) =>
  text
    .split('\n')
    .filter(line => !isFenceLine(line))
    .map(stripLine)
    .join(' ')
    .replaceAll(/\*\*|__|`/gu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()

const endsOnFence = (text: string) => isFenceLine(text.trimEnd().split('\n').at(-1) ?? '')

const openQuoteBody = (body: string, cut: boolean) => {
  if (!cut) return body
  if (endsOnFence(body)) return `${body.trimEnd()}\n…`

  return `${body}…`
}

const nonEmptyLines = (text: string) => text.split('\n').filter(line => line.trim() !== '').length

const hasMoreOf = (text: string, cut: boolean) => cut || nonEmptyLines(text) > 1 || Array.from(text.trim()).length > 90

const dateTip = (at: number) => new Date(at).toLocaleString()

const ageOf = (at: number, now: number) => {
  const compact = compactAge(at, now)
  return compact === 'now' ? 'just now' : `${compact} ago`
}

type Block =
  | {
      readonly _tag: 'Fold'
      readonly key: string
      readonly target: string
      readonly latest: NoticeEntry & { readonly notice: Payload }
      readonly earlier: ReadonlyArray<NoticeEntry & { readonly notice: Payload }>
    }
  | { readonly _tag: 'Raw'; readonly key: string; readonly entry: NoticeEntry }

const blocksOf = (entries: ReadonlyArray<NoticeEntry>): ReadonlyArray<Block> => {
  const blocks: Array<Block> = []
  let group: Array<NoticeEntry & { readonly notice: Payload }> = []
  const flush = () => {
    const latest = group.at(-1)
    if (latest === undefined) return
    const first = group[0]
    if (first === undefined) return
    blocks.push({
      _tag: 'Fold',
      key: `${first.notice.target}:${first.messageId}`,
      target: first.notice.target,
      latest,
      earlier: group.slice(0, -1).reverse(),
    })
    group = []
  }
  for (const entry of entries) {
    const notice = entry.notice
    if (notice === null) {
      flush()
      blocks.push({ _tag: 'Raw', key: `raw:${entry.messageId}:${String(blocks.length)}`, entry })
      continue
    }
    const current = group[0]
    if (current !== undefined && current.notice.target !== notice.target) flush()
    group.push({ ...entry, notice })
  }
  flush()
  return blocks
}

const ticked = PageVisibility.tick('60 seconds').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => ThreadNoticeMessage.Tick({ now }))))

const toggled = (keys: ReadonlyArray<string>, key: string) => (keys.includes(key) ? keys.filter(other => other !== key) : [...keys, key])

const Model = Schema.Struct({
  entries: Schema.Array(NoticeEntry),
  now: Schema.Number,
  openFolds: Schema.Array(Schema.String),
  openQuotes: Schema.Array(Schema.String),
  openMenu: Schema.String,
})

const Def = Html.component({ name: 'ThreadNotice', props: ThreadNoticeProps, model: Model, message: ThreadNoticeMessage, events: IslandEvents })

export const ThreadNoticeNoDeps = Def.make({
  init: $ => $.set({ entries: [], now: 0, openFolds: [], openQuotes: [], openMenu: '' }).run(ReadNotices.make()),
  update: {
    Loaded: ($, { entries, now }) => $.evolve({ entries, now }),
    Tick: ($, { now }) => $.evolve({ now }),
    OpenedThread: ($, { target, title, intent }) =>
      $.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: target, title } }, intent))),
    MenuToggled: ($, { key, open }) => $.evolve({ openMenu: open ? key : $.model.openMenu === key ? '' : $.model.openMenu }),
    MenuPicked: ($, { key, value, target, subscriber, title }) => {
      const closed = $.evolve({ openMenu: $.model.openMenu === key ? '' : $.model.openMenu })
      if (value === 'stop')
        return closed.emit(
          IslandEvents.RunCommand({
            command: 'threadnotify.unsubscribe',
            input: { threadId: target, subscriberThreadId: subscriber },
          }),
        )
      if (value === 'open') return closed.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: target, title } }, 'current')))
      return closed
    },
    ToggledFold: ($, { key }) => $.evolve({ openFolds: toggled($.model.openFolds, key) }),
    ToggledQuote: ($, { key }) => $.evolve({ openQuotes: toggled($.model.openQuotes, key) }),
  },
  subscriptions: ({ model }) => (model.entries.length === 0 ? [] : [Subscription.make('tick', ticked)]),
  view: (h, model) => {
    const parts = h.props.parts
    const entries = parts === undefined ? model.entries : entriesFromParts(parts, model.entries)
    const blocks = blocksOf(entries)
    if (blocks.length === 0) return h.div.class(styles.list).attr('data-notices', '0').attr('hidden', '')

    const openThread = (target: string, title: string) => (intent: 'current' | 'newTab' | 'split') =>
      ThreadNoticeMessage.OpenedThread({ target, title, intent })

    const quoteView = (notice: Payload, key: string) => {
      const quote = quoteOf(notice)
      const open = model.openQuotes.includes(key)
      const body = quote.body.trim() === '' ? null : quote.body
      const closedBody = body === null ? null : quote.cut ? `${plainQuote(body)}…` : plainQuote(body)
      const openBody = body === null ? null : openQuoteBody(body, quote.cut)
      const hasMore = (quote.reason !== null && hasMoreOf(quote.reason, false)) || (body !== null && hasMoreOf(body, quote.cut))
      const toggleLabel = open ? 'Show less' : 'Show more'
      return h.div
        .class(styles.quote)
        .attr('data-part', 'thread-notice-quote')
        .children(
          quote.reason !== null &&
            h.span
              .class(open ? styles.reasonOpen : classes(styles.reason, truncate))
              .attr('data-thread-notice-reason', '')
              .children(quote.reason),
          openBody !== null &&
            closedBody !== null &&
            (open
              ? h.div
                  .class(classes(prose, styles.quoteText))
                  .attr('data-thread-notice-body', '')
                  .children(...markdownNodes(h, openBody, { token: () => null, image: (_image, label) => label, breaks: true }))
              : h.div.class(classes(styles.quoteText, styles.clamped)).attr('data-thread-notice-body', '').children(closedBody)),
          open &&
            quote.cut &&
            Link.on(h.span.class(styles.openLink).attr('data-thread-notice-open', ''), {
              activate: openThread(notice.target, notice.title),
            }).children('Open thread'),
          hasMore &&
            h.button
              .attr('type', 'button')
              .class(styles.toggle)
              .attr('data-part', 'thread-notice-toggle')
              .attr('aria-expanded', open ? 'true' : 'false')
              .on('click', ThreadNoticeMessage.ToggledQuote({ key }))
              .children(toggleLabel),
        )
    }

    const earlierView = (entry: NoticeEntry & { readonly notice: Payload }) => {
      const view = stateOf(entry.notice)
      return h.div
        .key(entry.messageId)
        .class(styles.earlier)
        .attr('data-notice-earlier', entry.messageId)
        .children(
          h.div.class(styles.earlierLine).children(
            h.span
              .class(styles.iconBox)
              .attr('data-thread-notice-icon', '')
              .children(h.span.class(classes(view.icon, view.danger ? styles.danger : styles.quietIcon)).attr('aria-hidden', 'true')),
            h.span.class(styles.words).attr('data-part', 'thread-notice-words').children(view.words),
            h.span.attr('data-part', 'thread-notice-age').attr('data-tip', dateTip(entry.at)).class(styles.age).children(ageOf(entry.at, model.now)),
          ),
          quoteView(entry.notice, entry.messageId),
        )
    }

    const rowView = (block: Extract<Block, { readonly _tag: 'Fold' }>) => {
      const notice = block.latest.notice
      const view = stateOf(notice)
      const foldOpen = model.openFolds.includes(block.key)
      const count = block.earlier.length + 1
      const menuKey = `thread-notice-menu:${block.key}`
      return h.div
        .key(block.key)
        .class(styles.notice)
        .attr('data-part', 'thread-notice')
        .attr('data-thread', block.target)
        .attr('data-state', view.state)
        .children(
          h.div.class(styles.line).children(
            h.span
              .class(styles.iconBox)
              .attr('data-thread-notice-icon', '')
              .children(h.span.class(classes(view.icon, view.danger ? styles.danger : styles.quietIcon)).attr('aria-hidden', 'true')),
            h.div.class(styles.middle).children(
              Link.on(h.span.class(styles.title).attr('data-part', 'thread-notice-title').attr('data-tip', notice.title), {
                activate: openThread(notice.target, notice.title),
              }).children(h.span.class(classes(styles.titleText, truncate)).children(notice.title)),
              h.div.class(styles.meta).children(
                h.span.class(styles.words).attr('data-part', 'thread-notice-words').children(view.words),
                block.earlier.length > 0 &&
                  h.button
                    .attr('type', 'button')
                    .class(styles.count)
                    .attr('data-part', 'thread-notice-count')
                    .attr('aria-expanded', foldOpen ? 'true' : 'false')
                    .on('click', ThreadNoticeMessage.ToggledFold({ key: block.key }))
                    .children(`${String(count)} notices`),
                h.span
                  .attr('data-part', 'thread-notice-age')
                  .attr('data-tip', dateTip(block.latest.at))
                  .class(styles.age)
                  .children(ageOf(block.latest.at, model.now)),
              ),
            ),
            Menu(h, {
              key: menuKey,
              props: {
                open: model.openMenu === block.key,
                id: menuKey,
                items: [
                  { value: 'open', label: 'Open thread' },
                  { value: 'stop', label: 'Stop these notices' },
                ],
                side: 'bottom',
                align: 'end',
              },
              onEmit: {
                Picked: ({ value }) =>
                  ThreadNoticeMessage.MenuPicked({
                    key: block.key,
                    value,
                    target: notice.target,
                    subscriber: notice.subscriber,
                    title: notice.title,
                  }),
                RequestedOpen: () => ThreadNoticeMessage.MenuToggled({ key: block.key, open: true }),
                RequestedClose: () => ThreadNoticeMessage.MenuToggled({ key: block.key, open: false }),
                Highlighted: () => undefined,
                RequestedQuery: () => undefined,
                Settled: () => undefined,
              },
              view: menu =>
                h.span.class(styles.menuWrap).children(
                  menu
                    .trigger({ element: h.button })
                    .attr('type', 'button')
                    .attr('data-part', 'thread-notice-menu')
                    .attr('aria-label', `More for ${notice.title}`)
                    .class(styles.menuButton)
                    .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
                  menu.positioner(h.div.class(headerChip.positioner)).children(
                    menu.popup(h.div.class(headerChip.popup)).children(
                      menu
                        .item({ element: h.div, value: 'open' })
                        .class(headerChip.entry)
                        .children(h.span.class(classes(iconMasks.arrowRight, styles.menuIcon)).attr('aria-hidden', 'true'), 'Open thread'),
                      menu
                        .item({ element: h.div, value: 'stop' })
                        .class(headerChip.entry)
                        .children(h.span.class(classes(iconMasks.bellOff, styles.menuIcon)).attr('aria-hidden', 'true'), 'Stop these notices'),
                    ),
                  ),
                ),
            }),
          ),
          quoteView(notice, block.key),
          ...(foldOpen ? block.earlier.map(earlierView) : []),
        )
    }

    return h.div
      .class(styles.list)
      .attr('data-notices', String(blocks.length))
      .children(...blocks.map(block => (block._tag === 'Raw' ? h.pre.key(block.key).class(styles.raw).children(block.entry.text) : rowView(block))))
  },
})

/** Each notice reads its own slot's params (`local`): a shared layer would read the first notice's for all. */
export const ThreadNotice = ThreadNoticeNoDeps.pipe(Component.provide([ReadNotices.layer], { local: true }))

export default { component: ThreadNotice, events: IslandEvents } satisfies IslandModule
