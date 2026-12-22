/* oxlint-disable antislop/no-export-bag -- this module is the seam layout.ts and content.ts share: pure readers of a program's arguments (tones, icons, URLs, pairs, boards), each picked by name where a component draws; a namespace class would only add a level between a renderer and the word it reads. */

const { isComponent, isOptions, isRecord, list, text } = Coerce
import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { codeSpan } from '@notrecode/web-plugin/markdown-blocks'
import { Coerce } from '../../lang/coerce.ts'
import type { Value } from '../../lang/types.ts'
import type { RenderContext } from '../render-types.ts'

/**
 * Helpers the layout and content components share, ported from `rune-betterui` `components.js` (MIT): tone and icon
 * names, URL checks, the `titled` argument reading, pairs, boards and the unified diff text. Every colour is a design
 * token (apps/web/DESIGN.md); upstream's palettes and themes are not carried over.
 */

export type Child<M> = View.Content<M> | string

// --- tones --------------------------------------------------------------------------------------------------------

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'accent'

const aliasGroups: ReadonlyArray<readonly [Tone, ReadonlyArray<string>]> = [
  ['success', ['success', 'done', 'ok', 'pass', 'good', 'positive', 'green', 'live', 'complete', 'completed']],
  ['warning', ['warning', 'warn', 'pending', 'review', 'hold', 'amber', 'yellow', 'draft', 'todo', 'caution']],
  ['danger', ['danger', 'error', 'fail', 'failed', 'risk', 'blocked', 'bad', 'negative', 'red', 'critical']],
  ['info', ['info', 'note']],
  ['neutral', ['neutral', 'default', 'muted', 'gray', 'grey']],
  ['accent', ['accent', 'primary', 'brand', 'highlight', 'recommended', 'new']],
]
const toneAlias = new Map<string, Tone>(aliasGroups.flatMap(([tone, words]) => words.map(word => [word, tone] as const)))

/** The tone a word names (`"done"` → success), or `null` when it names none. */
export const toneOf = (value: Value | undefined): Tone | null => {
  if (typeof value !== 'string') return null
  return toneAlias.get(value.trim().toLowerCase()) ?? null
}

/** A small text label in a tone: 20 px tall, `xs` text, `xs` radius (DESIGN.md "Badges"). */
const badgeBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  height: '20px',
  paddingInline: 0.75,
  borderRadius: 'xs',
  fontSize: 'xs',
  fontWeight: 'medium',
  lineHeight: 'none',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
} as const

export const badgeClass = {
  success: css.class(badgeBase, { backgroundColor: 'success-subtle', color: 'success-ink' }),
  warning: css.class(badgeBase, { backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  danger: css.class(badgeBase, { backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  info: css.class(badgeBase, { backgroundColor: 'info-subtle', color: 'info-ink' }),
  neutral: css.class(badgeBase, { backgroundColor: 'bg-muted', color: 'fg-muted' }),
  accent: css.class(badgeBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
} satisfies { readonly [tone in Tone]: string }

const dotBase = { display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'full' } as const

/** A status dot in a tone; `hollow` is a ring for a step not reached. */
export const dotClass = {
  success: css.class(dotBase, { backgroundColor: 'success' }),
  warning: css.class(dotBase, { backgroundColor: 'warning' }),
  danger: css.class(dotBase, { backgroundColor: 'danger' }),
  info: css.class(dotBase, { backgroundColor: 'info' }),
  neutral: css.class(dotBase, { backgroundColor: 'fg-subtle' }),
  accent: css.class(dotBase, { backgroundColor: 'accent' }),
  hollow: css.class(dotBase, { borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'border-strong', backgroundColor: 'bg' }),
} satisfies { readonly [tone in Tone | 'hollow']: string }

/** Tone ink for text (Rich's `"danger"` style, a KeyValue value). */
export const inkClass = {
  success: css.class({ color: 'success-ink' }),
  warning: css.class({ color: 'warning-ink' }),
  danger: css.class({ color: 'danger-ink' }),
  info: css.class({ color: 'info-ink' }),
  neutral: css.class({ color: 'fg-muted' }),
  accent: css.class({ color: 'accent-ink' }),
} satisfies { readonly [tone in Tone]: string }

export const badge = <M>(h: Html.H<M>, label: string, tone: Tone): View.Content<M> => h.span.class(badgeClass[tone]).attr('data-tone', tone).children(label)

// --- icons --------------------------------------------------------------------------------------------------------

const iconWords = {
  check: 'circleCheck',
  done: 'circleCheck',
  ok: 'circleCheck',
  search: 'search',
  find: 'search',
  settings: 'settings',
  config: 'settings',
  gear: 'settings',
  chart: 'chart',
  stats: 'chart',
  analytics: 'chart',
  image: 'image',
  photo: 'image',
  picture: 'image',
  audio: 'play',
  video: 'play',
  file: 'file',
  doc: 'file',
  document: 'file',
  chat: 'chat',
  message: 'chat',
  code: 'terminal',
  terminal: 'terminal',
  shell: 'terminal',
  rocket: 'arrowUp',
  deploy: 'arrowUp',
  upload: 'arrowUp',
  download: 'download',
  git: 'branch',
  branch: 'branch',
  merge: 'merge',
  pr: 'pullRequest',
  test: 'flask',
  lab: 'flask',
  flask: 'flask',
  box: 'package',
  cube: 'package',
  package: 'package',
  star: 'bookmark',
  bookmark: 'bookmark',
  bug: 'alert',
  alert: 'alert',
  warning: 'alert',
  error: 'alert',
  time: 'clock',
  clock: 'clock',
  calendar: 'calendar',
  date: 'calendar',
  event: 'calendar',
  schedule: 'calendar',
  tasks: 'listChecks',
  todo: 'listChecks',
  checklist: 'listChecks',
  list: 'list',
  link: 'link',
  url: 'link',
  globe: 'globe',
  web: 'globe',
  shield: 'shield',
  security: 'shield',
  lock: 'key',
  key: 'key',
  refresh: 'refresh',
  sync: 'refresh',
  brain: 'bolt',
  idea: 'bolt',
  ai: 'bot',
  bot: 'bot',
  user: 'users',
  users: 'users',
  team: 'users',
  mail: 'mail',
  email: 'mail',
  home: 'home',
  book: 'book',
  docs: 'book',
  database: 'database',
  db: 'database',
  kanban: 'kanban',
  board: 'kanban',
  target: 'target',
  goal: 'target',
  activity: 'activity',
  palette: 'palette',
  design: 'palette',
  bolt: 'bolt',
  fast: 'bolt',
  plus: 'plus',
  add: 'plus',
  eye: 'eye',
  view: 'eye',
  trash: 'trash',
  delete: 'trash',
  pin: 'pin',
  history: 'history',
  layers: 'layers',
  compass: 'compass',
  wrench: 'wrench',
  tool: 'wrench',
  tools: 'wrench',
  gauge: 'gauge',
  performance: 'gauge',
} satisfies { readonly [word: string]: keyof typeof iconMasks }
const iconAlias = new Map(Object.entries(iconWords))

/** The mask class an icon word names (`"deploy"`), or `null`: an unknown icon is left out, never guessed. */
export const iconClass = (value: Value | undefined): string | null => {
  if (typeof value !== 'string') return null
  const word = value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, '-')
  const name = iconAlias.get(word) ?? iconAlias.get(word.replace(/-/gu, ''))
  return name === undefined ? null : iconMasks[name]
}

export const icon = <M>(h: Html.H<M>, value: Value | undefined): View.Content<M> | null => {
  const mask = iconClass(value)
  return mask === null ? null : h.span.class(mask).attr('aria-hidden', 'true')
}

// --- URLs ---------------------------------------------------------------------------------------------------------

const httpPattern = /^https?:\/\/[^\s]+$/iu
const mediaPattern = /^(?:https?:\/\/[^\s]+|data:image\/[a-z0-9.+-]+[;,][^\s]*)$/iu

/** An `http(s)` URL, trimmed, or `null`. */
export const httpUrl = (value: Value | undefined): string | null => {
  if (typeof value !== 'string') return null
  const url = value.trim()
  return httpPattern.test(url) ? url : null
}

/** An image source a card may load: `http(s)` or `data:image/…`; anything else (`javascript:`, `file:`) is `null`. */
export const imageUrl = (value: Value | undefined): string | null => {
  if (typeof value !== 'string') return null
  const url = value.trim()
  return mediaPattern.test(url) ? url : null
}

/** The host a URL names, without `www.`, for a link's caption. */
export const hostOf = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./u, '')
  } catch {
    return url
  }
}

// --- arguments ----------------------------------------------------------------------------------------------------

/** Upstream `titled`: a leading string is a title when more follows, a second one a subtitle when more follows. */
export const titled = (args: ReadonlyArray<Value>) => {
  let rest = args
  let title: string | null = null
  let subtitle: string | null = null
  if (typeof rest[0] === 'string' && rest.length > 1) {
    title = rest[0]
    rest = rest.slice(1)
    if (typeof rest[0] === 'string' && rest.length > 1) {
      subtitle = rest[0]
      rest = rest.slice(1)
    }
  }
  return { title, subtitle, rest }
}

/** A component's arguments with its trailing options map taken off. */
export interface Peeled {
  readonly args: ReadonlyArray<Value>
  readonly options: { readonly [key: string]: Value }
}

/** A trailing options map (`{id: "x", card: true}`) taken off the arguments. */
export const peelOptions = (args: ReadonlyArray<Value>): Peeled => {
  const last = args[args.length - 1]
  if (args.length > 1 && isOptions(last)) return { args: args.slice(0, -1), options: last }
  return { args, options: {} }
}

/** A list value, narrowed so its items stay `Value`s. */
export const isList = (value: Value | undefined): value is ReadonlyArray<Value> => Array.isArray(value)

/** A field of a map by the first key present (`{label|name|title}`). */
export const field = (value: Value | undefined, ...keys: ReadonlyArray<string>): Value | undefined => {
  if (!isRecord(value) || isComponent(value)) return undefined
  for (const key of keys) if (Object.hasOwn(value, key)) return value[key]
  return undefined
}

/** Label/value pairs from a map, `[label, value]` lists or `{label, value}` maps (upstream `pairsOf`). */
export const pairsOf = (value: Value | undefined): ReadonlyArray<readonly [string, Value]> => {
  if (isRecord(value) && !isComponent(value) && field(value, 'label', 'name', 'key', 'x') === undefined)
    return Object.entries(value).map(([key, item]) => [key, item] as const)
  return list(value).flatMap(item => {
    if (isList(item)) return [[text(item[0]), item[1] ?? null] as const]
    const label = field(item, 'label', 'name', 'key', 'x')
    if (label !== undefined) return [[text(label), field(item, 'raw', 'value', 'y') ?? null] as const]
    return []
  })
}

/** Initials for an avatar: first letters of the first and last word, upper case. */
export const initials = (name: string): string => {
  const words = name
    .trim()
    .split(/\s+/u)
    .filter(word => word.length > 0)
  const first = words[0]?.[0] ?? '?'
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? '') : ''
  return (first + last).toUpperCase()
}

/** Upstream's string hash (`h * 31 + code`, unsigned): the same name always gets the same identity colour. */
export const hashOf = (value: string): number => {
  let hash = 0
  for (let index = 0; index < value.length; index++) hash = (hash * 31 + value.charCodeAt(index)) >>> 0
  return hash
}

const avatarBase = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: 'none',
  width: '28px',
  height: '28px',
  borderRadius: 'full',
  fontSize: '2xs',
  fontWeight: 'medium',
  lineHeight: 'none',
  overflow: 'hidden',
} as const

/** Identity colours (DESIGN.md: agent-N for avatars), picked by the name's hash. */
export const avatarClasses: ReadonlyArray<string> = [
  css.class(avatarBase, { backgroundColor: 'agent-1-subtle', color: 'agent-1' }),
  css.class(avatarBase, { backgroundColor: 'agent-2-subtle', color: 'agent-2' }),
  css.class(avatarBase, { backgroundColor: 'agent-3-subtle', color: 'agent-3' }),
  css.class(avatarBase, { backgroundColor: 'agent-4-subtle', color: 'agent-4' }),
  css.class(avatarBase, { backgroundColor: 'agent-5-subtle', color: 'agent-5' }),
  css.class(avatarBase, { backgroundColor: 'agent-6-subtle', color: 'agent-6' }),
]

export const avatarBadge = <M>(h: Html.H<M>, name: string): View.Content<M> =>
  h.span
    .class(avatarClasses[hashOf(name) % avatarClasses.length] ?? avatarClasses[0] ?? null)
    .attr('aria-hidden', 'true')
    .children(initials(name))

// --- diff ---------------------------------------------------------------------------------------------------------

export type DiffLine = { readonly kind: 'same' | 'removed' | 'added'; readonly text: string }

/** The lines two texts share at the start and end kept as context, the middle as removed then added (upstream). */
export const diffLines = (before: string, after: string): ReadonlyArray<DiffLine> => {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return [
    ...a.slice(0, start).map(line => ({ kind: 'same' as const, text: line })),
    ...a.slice(start, a.length - end).map(line => ({ kind: 'removed' as const, text: line })),
    ...b.slice(start, b.length - end).map(line => ({ kind: 'added' as const, text: line })),
    ...a.slice(a.length - end).map(line => ({ kind: 'same' as const, text: line })),
  ]
}

/** The unified diff a DiffCard copies: `--- a/file`, `+++ b/file`, one hunk, ` `/`-`/`+` lines. */
export const unifiedDiff = (file: string, before: string, after: string): string => {
  const lines = diffLines(before, after)
  const oldCount = lines.filter(line => line.kind !== 'added').length
  const newCount = lines.filter(line => line.kind !== 'removed').length
  const prefix = { same: ' ', removed: '-', added: '+' } as const
  return [`--- a/${file}`, `+++ b/${file}`, `@@ -1,${String(oldCount)} +1,${String(newCount)} @@`, ...lines.map(line => prefix[line.kind] + line.text)].join(
    '\n',
  )
}

// --- board --------------------------------------------------------------------------------------------------------

export type Board = ReadonlyArray<readonly [string, ReadonlyArray<string>]>

const cardText = (value: Value): string => {
  if (typeof value === 'string' || typeof value === 'number') return text(value)
  if (isList(value)) return text(value[0])
  if (isComponent(value)) return text(value.args[0])
  return text(field(value, 'title', 'label', 'name', 'text'))
}

/** A board from `[[column, [cards]]]` or `[{title, cards}]` (upstream `w5BoardOf`); cards read as text. */
export const boardOf = (value: Value | undefined): Board =>
  list(value).flatMap(column => {
    if (isList(column)) {
      const cards = list(column[1]).map(cardText)
      return [[text(column[0]), cards] as const]
    }
    const title = field(column, 'title', 'label', 'name')
    if (title === undefined) return []
    return [[text(title), list(field(column, 'cards', 'items', 'entries')).map(cardText)] as const]
  })

/** A card moved from one column to the end of another; the same board when the move is out of range. */
export const moveCard = (board: Board, from: number, index: number, to: number): Board => {
  const card = board[from]?.[1][index]
  if (card === undefined || board[to] === undefined || from === to) return board
  return board.map(([title, cards], column) => {
    if (column === from) return [title, cards.filter((_, at) => at !== index)] as const
    if (column === to) return [title, [...cards, card]] as const
    return [title, cards] as const
  })
}

// --- rich text ----------------------------------------------------------------------------------------------------

const richStyles = {
  small: css.class({ fontSize: 'xs' }),
  link: css.class({
    display: 'inline',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    font: 'inherit',
    color: 'accent-ink',
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    _disabled: { cursor: 'default' },
  }),
}

interface Span {
  readonly text: string
  readonly strong: boolean
  readonly em: boolean
  readonly code: boolean
  readonly strike: boolean
  readonly small: boolean
  readonly tone: Tone | null
  readonly size: number | null
  readonly href: string | null
}

const spanOf = (segment: Value): Span | null => {
  const base: Span = { text: '', strong: false, em: false, code: false, strike: false, small: false, tone: null, size: null, href: null }
  if (typeof segment === 'string' || typeof segment === 'number') return { ...base, text: text(segment) }
  if (isList(segment)) {
    let span: Span = { ...base, text: text(segment[0]) }
    let link = false
    for (const style of segment.slice(1)) {
      if (typeof style === 'number') {
        if (style >= 6 && style <= 72) span = { ...span, size: style }
        continue
      }
      if (typeof style !== 'string') continue
      const url = httpUrl(style)
      if (url !== null) {
        span = { ...span, href: url }
        continue
      }
      const word = style.trim().toLowerCase()
      if (['strong', 'bold', 'negrita'].includes(word)) span = { ...span, strong: true }
      else if (['em', 'italic', 'cursiva'].includes(word)) span = { ...span, em: true }
      else if (['code', 'mono'].includes(word)) span = { ...span, code: true }
      else if (['strike', 'tachado'].includes(word)) span = { ...span, strike: true }
      else if (word === 'small') span = { ...span, small: true }
      else if (['link', 'enlace', 'url'].includes(word)) link = true
      else if (toneOf(word) !== null) span = { ...span, tone: toneOf(word) }
    }
    if (link && span.href === null) span = { ...span, href: httpUrl(span.text) }
    return span
  }
  if (isRecord(segment) && !isComponent(segment)) {
    const kind = text(field(segment, 'style', 'kind')).toLowerCase()
    const size = field(segment, 'size')
    return {
      ...base,
      text: text(field(segment, 'text', 'label', 'value')),
      strong: Boolean(field(segment, 'bold', 'strong')) || kind === 'strong' || kind === 'bold',
      em: Boolean(field(segment, 'italic', 'em')) || kind === 'em' || kind === 'italic',
      code: Boolean(field(segment, 'mono', 'code')) || kind === 'code' || kind === 'mono',
      strike: kind === 'strike',
      small: kind === 'small',
      tone: toneOf(field(segment, 'color', 'tone')),
      size: typeof size === 'number' && size >= 6 && size <= 72 ? size : null,
      href: httpUrl(field(segment, 'href', 'url')),
    }
  }
  return null
}

/** Rich text as nodes: styled spans, never HTML. A link copies its URL; the page is never navigated. */
export const richNodes = <M>(ctx: RenderContext<M>, segments: ReadonlyArray<Value>): ReadonlyArray<Child<M>> => {
  const { h } = ctx
  return segments.flatMap((segment, index): ReadonlyArray<Child<M>> => {
    if (isComponent(segment)) return ctx.render(segment, String(index))
    const span = spanOf(segment)
    if (span === null || span.text === '') return []
    let node: Child<M> = span.text
    if (span.code) node = h.code.class(codeSpan).children(node)
    if (span.strong) node = h.strong.children(node)
    if (span.em) node = h.em.children(node)
    if (span.strike) node = h.s.children(node)
    if (span.tone !== null || span.small || span.size !== null) {
      node = h.span
        .class(span.tone === null ? null : inkClass[span.tone], span.small ? richStyles.small : null)
        .style({ fontSize: span.size === null ? undefined : `${String(span.size)}px` })
        .children(node)
    }
    if (span.href !== null)
      node = Button(h, { props: { type: 'button' }, onPress: ctx.copy(span.href) })
        .class(richStyles.link)
        .attr('title', span.href)
        .attr('data-notreui-link', span.href)
        .children(node)
    return [node]
  })
}
