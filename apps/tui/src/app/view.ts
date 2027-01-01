import { dialogBodyText } from '@notrecode/ui-control/dialog'
import type { ScreenRow } from './screens/spec.ts'
import { Match } from 'effect'
import { type Cursor } from '../render/paint.ts'
import { Canvas, type Rect, type Screen } from '../render/screen.ts'
import type { Style } from '../render/style.ts'
import { Text } from '../render/text.ts'
import { Fuzzy } from './fuzzy.ts'
import { Layout } from './layout.ts'
import { Look } from './look.ts'
import { Pastes } from './pastes.ts'
import { Selection } from './selection.ts'
import { Lists, type Row } from './lists.ts'
import type { Span } from './markdown.ts'
import { KeyHelp } from './key-help.ts'
import type { AffordanceAction, Field, Model, Overlay, Target } from './model.ts'
import { Results, type ResultRow } from './result-content.ts'
import { ScreenRegistry } from './screens/index.ts'
import { ScreenSpecs } from './screens/spec.ts'
import { MentionsMenu } from './mentions.ts'
import { coreItemOf, type FrameRegion, type TuiRegion } from './regions.ts'
import { Slash } from './slash.ts'
import type { Theme } from './theme.ts'
import { Timeline, type TimelineRow } from './timeline.ts'
import { type FindMatch, TranscriptFind } from './transcript-find.ts'
import { TranscriptViewport } from './transcript-viewport.ts'
import { Update } from './update.ts'
import { StatusLine, type StatusLineEntry } from '@notrecode/runtime-contracts/status-line'
import { TuiStatusLine } from './status-line.ts'

/** A drawn region a mouse event can land on. Later entries are drawn on top. */
export interface Hit {
  readonly rect: Rect
  readonly target: Target
}

export interface Frame {
  readonly screen: Screen
  readonly cursor: Cursor
  /** What each drawn region, row and button stands for, so a click lands on what is drawn (`hitTest`). */
  readonly hits: ReadonlyArray<Hit>
  /** Every named part this frame painted, with the rectangle it painted into (`regions.ts`). */
  readonly regions: ReadonlyArray<FrameRegion>
}

/**
 * The question an armed screen key words for its row (`ScreenAction.ask`), or `''` when it words none or the row no
 * longer reads as it expects: the footer then asks with the key alone, as it always did.
 */
const askOf = (action: { readonly ask?: ((row: ScreenRow) => string) | undefined } | undefined, row: ScreenRow): string => {
  if (action?.ask === undefined) return ''
  try {
    return action.ask(row)
  } catch {
    return ''
  }
}

/** Records one region the frame just painted, under the items filling it: its built-in content unless contributions do. */
const named = (regions: Array<FrameRegion>, name: TuiRegion, rect: Rect, items: ReadonlyArray<string> = [coreItemOf(name)]): void => {
  regions.push({ name, items, rect })
}

/** The topmost target under a cell, or null. */
export const hitTest = (hits: ReadonlyArray<Hit>, x: number, y: number): Target | null => hits.findLast(hit => Layout.contains(hit.rect, x, y))?.target ?? null

/** Draws spans left to right from `x`, clipped at `maxX`; returns the next column. */
const drawSpans = (screen: Screen, x: number, y: number, spans: ReadonlyArray<Span>, maxX: number): number => {
  let column = x
  for (const span of spans) column = Canvas.put(screen, column, y, span.text, span.style, maxX)
  return column
}

/** The `[k] label` buttons of a card line, as column ranges from the line's start. */
const cardButtons = (text: string): ReadonlyArray<{ readonly key: string; readonly from: number; readonly width: number }> =>
  [...text.matchAll(/\[(\w+)\] [^[]*?(?=\s{2}|$)/gu)].map(match => ({
    key: match[1] ?? '',
    from: Text.width(text.slice(0, match.index)),
    width: Text.width(match[0]),
  }))

/** Marks the matches of one drawn line: the current one takes the badge, the rest the warning color, no row hidden. */
const highlightMatches = (
  screen: Screen,
  inner: Rect,
  y: number,
  line: TimelineRow,
  matches: ReadonlyArray<FindMatch>,
  current: FindMatch | undefined,
  theme: Theme,
) => {
  const text = line.spans.map(span => span.text).join('')
  for (const match of matches) {
    const { from, width } = TranscriptFind.columns(text, match)
    if (width === 0) continue
    const style = match === current ? theme.badge : theme.warn
    Canvas.restyle(screen, { x: inner.x + from, y, width, height: 1 }, () => style)
  }
}

const drawTimeline = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>) => {
  hits.push({ rect, target: { _tag: 'Region', focus: 'timeline' } })
  const focused = model.focus === 'timeline' || model.focus === 'card'
  const column = Look.column(model.look)
  if (!column) {
    const thread = model.threads.find(entry => entry.id === model.selected)
    const title = Text.truncate(model.selected === null ? 'new thread' : (thread?.title ?? 'thread'), rect.width - 6)
    Canvas.box(screen, rect, focused ? theme.focusBorder : theme.border, title)
    // The title names the open thread: a click takes the list of threads, as `/threads` does.
    hits.push({
      rect: { x: rect.x + 2, y: rect.y, width: Math.max(0, Math.min(Text.width(` ${title} `), rect.width - 4)), height: 1 },
      target: { _tag: 'Affordance', action: 'threads' },
    })
  }
  // The column frame has no box: the transcript takes the whole rect, its edge rows included.
  const inner: Rect = column ? rect : { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 }
  if (inner.width <= 0 || inner.height <= 0) return
  const banner: Array<TimelineRow> =
    model.error === '' ? [] : Text.wrap(`! ${model.error}`, inner.width - 1).map(row => ({ spans: [{ text: ` ${row}`, style: theme.error }] }))
  const transcript = Timeline.of(model, inner.width, theme)
  const lines = transcript.rows
  const room = Math.max(0, inner.height - banner.length)
  const drawn = TranscriptViewport.window(model.timeline.view, room, transcript.blocks)
  const start = drawn.start
  const window = drawn.rows
  const selected = model.timeline.selected
  const finding = model.find.query.text !== ''
  // The count and the highlights come from the one projection find walks (`Timeline.searchable`): the frame keeps drawing
  // the folds the reader chose, and a payload a card holds folded is still a match on a row that is not drawn yet.
  const projection = finding ? Timeline.searchable(model, inner.width, theme) : undefined
  const matches =
    projection === undefined ? TranscriptFind.none : TranscriptFind.matches(Timeline.findable(projection.rows, projection.blocks), model.find.query.text)
  const currentMatch = TranscriptFind.current(matches, model.find.index)
  banner.forEach((line, row) => drawSpans(screen, inner.x, inner.y + row, line.spans, inner.x + inner.width))
  lines.slice(start, start + room).forEach((line, row) => {
    const y = inner.y + banner.length + row
    if (line.fill !== undefined) Canvas.fill(screen, { x: inner.x, y, width: inner.width, height: 1 }, line.fill)
    drawSpans(screen, inner.x, y, line.spans, inner.x + inner.width)
    const drawn = window[row]
    if (drawn !== undefined && matches.length > 0)
      highlightMatches(
        screen,
        inner,
        y,
        line,
        matches.filter(match => match.itemKey === drawn.itemKey && match.sourceOffset === drawn.sourceOffset),
        currentMatch,
        theme,
      )
    const lineRect = { x: inner.x, y, width: inner.width, height: 1 }
    if (line.item !== undefined) hits.push({ rect: lineRect, target: { _tag: 'Item', index: line.item } })
    if (line.card !== undefined) hits.push({ rect: lineRect, target: { _tag: 'Region', focus: 'card' } })
    if (line.card === 'buttons') {
      const text = line.spans.map(span => span.text).join('')
      for (const button of cardButtons(text))
        hits.push({ rect: { x: inner.x + button.from, y, width: button.width, height: 1 }, target: { _tag: 'CardKey', key: button.key } })
    }
    if (model.focus === 'timeline' && selected !== null && line.item === selected && line === lines.find(entry => entry.item === selected))
      Canvas.restyle(screen, { x: inner.x, y, width: inner.width, height: 1 }, style => ({ ...style, ...theme.selected }))
  })
  if (model.selection !== null) {
    const order = Selection.order(model.selection)
    const right = inner.x + inner.width - 1
    const bottom = inner.y + inner.height - 1
    for (let y = Math.max(inner.y, order.from.y); y <= Math.min(bottom, order.to.y); y++) {
      const startX = y === order.from.y ? Math.max(inner.x, order.from.x) : inner.x
      const endX = y === order.to.y ? Math.min(right, order.to.x) : right
      Canvas.restyle(screen, { x: startX, y, width: Math.max(0, endX - startX + 1), height: 1 }, style => ({ ...style, ...theme.selected }))
    }
  }
  const below = Math.max(0, lines.length - room - start)
  if (below > 0) Canvas.put(screen, rect.x + rect.width - 12, rect.y + rect.height - 1, ` ↓ ${below} `, theme.muted, rect.x + rect.width - 1)
  if (start > 0 && rect.width > 30) Canvas.put(screen, rect.x + rect.width - 12, rect.y, ` ↑ ${start} `, theme.muted, rect.x + rect.width - 1)
  // The find bar takes the bottom border row: the query, how many rows of the loaded thread hold it, and no way out but
  // Esc, which the status line already names.
  if (model.find.searching || finding) {
    const y = rect.y + rect.height - 1
    const end = rect.x + rect.width - 13
    // The bar replaces the border line it sits on, so the query never reads as part of the box.
    Canvas.fill(screen, { x: rect.x + 1, y, width: Math.max(0, rect.width - 2), height: 1 }, theme.faint)
    const slash = Canvas.put(screen, rect.x + 1, y, '/', theme.faint, end)
    if (model.find.query.text === '') Canvas.put(screen, slash, y, ' find in this thread', theme.faint, end)
    else {
      const typed = Canvas.put(screen, slash, y, ` ${model.find.query.text}`, theme.text, end)
      Canvas.put(screen, typed + 1, y, ` ${TranscriptFind.label(matches, model.find.index)} `, theme.muted, end)
    }
  }
  // A parked approval the reader scrolled away from says where it is and how to get there; it never decides for them.
  if (model.pending !== null && !Timeline.drawn(window)) {
    const chip = ' ⏸ permission · end latest '
    const end = Canvas.put(screen, rect.x + 2, rect.y + rect.height - 1, chip, theme.warn, rect.x + rect.width - 13)
    hits.push({ rect: { x: rect.x + 2, y: rect.y + rect.height - 1, width: end - rect.x - 2, height: 1 }, target: { _tag: 'Affordance', action: 'latest' } })
  }
}

const drawSidebar = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>) => {
  hits.push({ rect, target: { _tag: 'Region', focus: 'sidebar' } })
  const focused = model.focus === 'sidebar'
  const threads = Lists.sidebarThreads(model)
  Canvas.box(screen, rect, focused ? theme.focusBorder : theme.border, `${model.sidebar.archived ? 'archived' : 'threads'} ${threads.length}`)
  const x = rect.x + 1
  const width = rect.width - 2
  const searching = model.sidebar.searching
  const query = model.sidebar.query.text
  Canvas.put(screen, x, rect.y + 1, Text.fit(searching ? `/ ${query}` : '/ search', width), searching ? theme.text : theme.faint)
  const start = Update.sidebarStart(model)
  const rows = rect.height - 3
  if (threads.length === 0 && model.connection === 'ready')
    Canvas.put(screen, x, rect.y + 2, Text.fit(searching ? ' no match' : model.sidebar.archived ? ' nothing archived' : ' no threads yet', width), theme.faint)
  threads.slice(start, start + rows).forEach((thread, offset) => {
    const index = start + offset
    const current = thread.id === model.selected
    const marker = index === model.sidebar.index && focused ? '›' : current ? '●' : ' '
    const style = index === model.sidebar.index && focused ? theme.selected : current ? theme.accent : theme.text
    Canvas.put(screen, x, rect.y + 2 + offset, Text.fit(`${marker} ${thread.title}`, width), style)
    hits.push({ rect: { x, y: rect.y + 2 + offset, width, height: 1 }, target: { _tag: 'Thread', id: thread.id } })
  })
}

/**
 * The rows plugins suggest for the draft (`DraftSuggestion`), one each, drawn right above the composer under the first
 * one's heading, each naming the key that presses it. A row is a press target: picking it writes its text into the
 * composer without sending. Open threads never draw the block.
 */
const drawSuggestions = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>) => {
  const rows = Layout.suggestions(model)
  Canvas.box(screen, rect, theme.border, rows[0]?.title ?? '')
  rows.forEach((row, index) => {
    const y = rect.y + 1 + index
    Canvas.put(screen, rect.x + 2, y, Text.truncate(`ctrl+${index + 1} ${row.label}`, Math.max(1, rect.width - 4)), theme.muted, rect.x + rect.width - 2)
    hits.push({ rect: { x: rect.x + 1, y, width: rect.width - 2, height: 1 }, target: { _tag: 'Suggestion', index } })
  })
}

/** The other cards of the open thread, one `title · summary` line each, right above the composer: the phone strip's lines. */
const drawAboveCards = (screen: Screen, rect: Rect, model: Model, theme: Theme) => {
  Canvas.box(screen, rect, theme.border, 'context')
  Layout.aboveCards(model).forEach((card, index) => {
    const line = [card.title, card.summary, card.delta].filter(part => part !== null && part !== '').join(' · ')
    Canvas.put(screen, rect.x + 2, rect.y + 1 + index, Text.truncate(line, Math.max(1, rect.width - 4)), theme.muted, rect.x + rect.width - 2)
  })
}

/** The card that needs the person now: why, its first rows, and its actions on ctrl+1..4. */
const drawThreadCard = (screen: Screen, rect: Rect, model: Model, theme: Theme) => {
  const card = Layout.threadCard(model)
  if (card === null) return
  Canvas.box(screen, rect, theme.focusBorder, card.title)
  const width = Math.max(1, rect.width - 4)
  const maxX = rect.x + rect.width - 2
  Canvas.put(screen, rect.x + 2, rect.y + 1, Text.truncate(card.needs ?? card.summary ?? '', width), theme.warn, maxX)
  const rows = card.rows.slice(0, rect.height - 3 - (card.actions.length > 0 ? 1 : 0))
  rows.forEach((row, index) => {
    const line = [row.label, row.detail, row.value].filter(part => part !== null && part !== '').join(' · ')
    Canvas.put(screen, rect.x + 2, rect.y + 2 + index, Text.truncate(line, width), theme.text, maxX)
  })
  if (card.actions.length === 0) return
  const actions = card.actions.map((action, index) => `ctrl+${index + 1} ${action.title}`).join('  ')
  Canvas.put(screen, rect.x + 2, rect.y + rect.height - 2, Text.truncate(actions, width), theme.accent, maxX)
}

/** The pending operator, text object or find as the composer title spells it. */
const pendingLabel = (model: Model): string => {
  const pending = model.vim.pending
  if (pending === null) return ''
  if (pending._tag === 'Operator') return ` ${pending.operator}`
  if (pending._tag === 'TextObject') return ` ${pending.operator}${pending.scope === 'inner' ? 'i' : 'a'}`
  if (pending._tag === 'Replace') return ' r'
  if (pending._tag === 'Find') return ` ${pending.motion}`
  return ' g'
}

/** The Vim mode indicator at the front of the composer title: `NORMAL`, `INSERT`, `REPLACE`, a pending command or search query. */
const vimLabel = (model: Model): string => {
  if (!model.vim.enabled) return ''
  const input = model.vim.search.input
  if (input !== null) return `NORMAL ${input.direction === 'forward' ? '/' : '?'}${input.text}▏`
  const count = `${model.vim.operatorCount > 0 ? model.vim.operatorCount : ''}${model.vim.count > 0 ? model.vim.count : ''}`
  const pending = pendingLabel(model)
  return `${model.vim.mode.toUpperCase()}${count === '' ? '' : ` ${count}`}${pending}`
}

const composerTitle = (model: Model): string => {
  const title =
    model.selected === null
      ? 'new thread · enter sends'
      : model.run !== null && model.run.state !== 'waitingApproval'
        ? 'steer · enter next step · meta+enter now'
        : 'message · enter sends · ctrl+j newline'
  const vim = vimLabel(model)
  return vim === '' ? title : `${vim} · ${title}`
}

const drawComposer = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>): Cursor => {
  if (rect.height <= 0) return null
  hits.push({ rect, target: { _tag: 'Region', focus: 'composer' } })
  const focused = model.focus === 'composer' && model.overlay._tag === 'None'
  if (Look.column(model.look)) return drawPromptComposer(screen, rect, model, theme, hits, focused)
  Canvas.box(screen, rect, focused ? theme.focusBorder : theme.border, Text.truncate(composerTitle(model), rect.width - 6))
  const padding = theme.contentPadding
  const width = Math.max(1, rect.width - padding * 2)
  const view = Pastes.view(model.composer, model.pastes, width)
  const rows = view.rows
  const visible = rect.height - 2
  const caret = view.caret
  const start = Math.max(0, Math.min(rows.length - visible, caret.row - visible + 1))
  for (let offset = 0; offset < visible; offset++) {
    const index = start + offset
    const x = rect.x + padding
    const y = rect.y + 1 + offset
    const rowRect = { x, y, width, height: 1 }
    hits.push({ rect: rowRect, target: { _tag: 'ComposerLine', x, offsets: view.offsets(index) } })
    const row = rows[index]
    if (row === undefined) continue
    const block = view.blocks.find(entry => index >= entry.row && index <= entry.endRow)
    const style = block === undefined ? theme.text : index === block.row ? theme.accent : theme.codeBlock
    Canvas.put(screen, x, y, row, style, rect.x + rect.width - padding)
    if (block !== undefined && index === block.row)
      hits.push({
        rect: { x: x + block.column, y, width: Math.min(block.width, width - block.column), height: 1 },
        target: { _tag: 'Paste', index: block.index },
      })
  }
  const anchor = model.composer.anchor
  const selected =
    anchor === undefined || anchor === model.composer.caret
      ? null
      : { from: Math.min(anchor, model.composer.caret), to: Math.max(anchor, model.composer.caret) }
  if (selected !== null) {
    const from = view.position(selected.from)
    const to = view.position(selected.to)
    for (let row = from.row; row <= to.row; row++) {
      const y = rect.y + 1 + row - start
      if (y < rect.y + 1 || y >= rect.y + 1 + visible) continue
      const startX = row === from.row ? from.column : 0
      const endX = row === to.row ? to.column : width
      Canvas.restyle(screen, { x: rect.x + padding + startX, y, width: Math.max(0, endX - startX), height: 1 }, style => ({ ...style, ...theme.selected }))
    }
  }
  return focused ? { x: rect.x + padding + caret.column, y: rect.y + 1 + caret.row - start } : null
}

/**
 * The column frame's composer (`tui.look.frame: column`): the draft between two full-width rules, its first row after the
 * look's prompt and the rest under the text. A Vim mode, when on, takes the right end of the top rule.
 */
const drawPromptComposer = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>, focused: boolean): Cursor => {
  const rule = '─'.repeat(Math.max(0, rect.width))
  Canvas.put(screen, rect.x, rect.y, rule, theme.faint, rect.x + rect.width)
  Canvas.put(screen, rect.x, rect.y + rect.height - 1, rule, theme.faint, rect.x + rect.width)
  const vim = vimLabel(model)
  if (vim !== '') Canvas.put(screen, rect.x + rect.width - Text.width(vim) - 2, rect.y, ` ${vim} `, theme.muted, rect.x + rect.width)
  // The effort the next turn thinks with, right-aligned above the composer until the thread has a message
  // (`tui.look.effortRow`), as the empty row there holds nothing else.
  const effort = model.statusFacts.effort
  if (model.look.effortRow === true && effort !== null && model.messages.length === 0 && rect.y > 0) {
    const text = `${Look.effortGlyph(effort)} ${effort} · /effort`
    Canvas.put(screen, Math.max(rect.x, rect.x + rect.width - Text.width(text) - 2), rect.y - 1, text, theme.muted, rect.x + rect.width)
  }
  const prompt = Look.prompt(model.look)
  const margin = Text.width(prompt)
  const width = Math.max(1, rect.width - margin)
  const view = Pastes.view(model.composer, model.pastes, width)
  const visible = rect.height - 2
  const caret = view.caret
  const start = Math.max(0, Math.min(view.rows.length - visible, caret.row - visible + 1))
  for (let offset = 0; offset < visible; offset++) {
    const index = start + offset
    const y = rect.y + 1 + offset
    const x = rect.x + margin
    hits.push({ rect: { x, y, width, height: 1 }, target: { _tag: 'ComposerLine', x, offsets: view.offsets(index) } })
    if (index === 0) Canvas.put(screen, rect.x, y, prompt, theme.text, rect.x + rect.width)
    // An empty composer shows the look's example prompt (`tui.look.placeholder`), faint, where the text will go.
    if (index === 0 && model.composer.text === '' && model.look.placeholder !== undefined)
      Canvas.put(screen, x, y, Text.truncate(model.look.placeholder, width), theme.faint, rect.x + rect.width)
    const row = view.rows[index]
    if (row === undefined) continue
    const block = view.blocks.find(entry => index >= entry.row && index <= entry.endRow)
    const style = block === undefined ? theme.text : index === block.row ? theme.accent : theme.codeBlock
    Canvas.put(screen, x, y, row, style, rect.x + rect.width)
  }
  return focused ? { x: rect.x + margin + caret.column, y: rect.y + 1 + caret.row - start } : null
}

/**
 * A chip that is a hit target: its role's style with an underline, the one cue a terminal draws before a press. SGR 1002
 * reports motion only while a button is down (`paint` never asks for 1003), so there is no hover state to style.
 */
const clickable = (style: Style): Style => ({ ...style, underline: true })

/** One chip of the status line: its text, its look, and what a click opens. */
interface StatusChip {
  readonly text: string
  readonly style: Style
  readonly action: AffordanceAction | null
}

/** The theme style a status item's tone draws with (`StatusItem.tone`); an item without one is muted, like the numbers. */
const statusTones = { accent: 'accent', warning: 'warn', danger: 'error', muted: 'muted' } as const satisfies Record<string, keyof Theme>

/** The action a click on a status chip runs, or null when it is not clickable. */
const statusAction = (id: string): AffordanceAction | null => {
  switch (id) {
    case 'place':
    case 'status':
      return 'connection'
    case 'model':
      return 'picker'
    case 'mode':
      return 'mode'
    case 'pairing':
      return 'pairing'
    default:
      return null
  }
}

/** The style of one status chip: its role's clickable look, or its tone. */
const statusChipStyle = (entry: StatusLineEntry, theme: Theme, bar: (style: Style) => Style, statusStyle: Style): Style => {
  switch (entry.id) {
    case 'place':
    case 'pairing':
      return clickable(theme.statusKey)
    case 'status':
      return clickable(bar(statusStyle))
    case 'model':
      return clickable(theme.statusBar)
    case 'mode':
      return clickable(bar(theme.warn))
    case 'notice':
      return bar(theme.accent)
    case 'statusline-hint':
      return bar(theme.warn)
    default:
      if (entry.tone !== null) return bar(theme[statusTones[entry.tone] ?? 'muted'])
      return entry.plugin ? bar(theme.muted) : bar(theme.statusBar)
  }
}

/** The footer's right-hand warning notice (`tui.look.warningsHint`) while open health entries exist. */
const warningNotice = (model: Model): string | null => {
  const template = model.look.warningsHint
  const count = model.statusFacts.warnings ?? 0
  if (template === undefined || count <= 0) return null
  return template.replaceAll('{count}', String(count)).replaceAll('{s}', count === 1 ? '' : 's')
}

/**
 * The footer the look draws instead of the bar (`tui.look.status: footer`): dim words under the composer, the approval
 * mode in the look's words (a click opens the mode, as the bar's chip does), then the look's hint or the keys of what
 * the person is doing, joined by ` · `; the agents key while the composer is empty, and the warning notice on the right.
 */
const drawFooter = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>, named = false) => {
  const right = rect.x + rect.width
  let column = rect.x + 2
  const approval = model.statusFacts.approval
  // Under a row of values the mode shows only in the look's own words: a bare mode id there would be noise.
  const mode = named ? (approval === null ? null : (model.look.modeLabels?.[approval] ?? null)) : Look.modeLabel(model.look, approval)
  const warning = warningNotice(model)
  const warningAt = warning === null ? null : Math.max(column, right - Text.width(warning) - 1)
  const limit = warningAt === null ? right : Math.max(column, warningAt - 2)
  const pieces: Array<{ readonly text: string; readonly style: Style; readonly action?: AffordanceAction }> = []
  if (mode !== null) pieces.push({ text: mode, style: theme.muted, action: 'mode' })
  if (named && model.look.agentsHint !== undefined && model.composer.text === '') pieces.push({ text: model.look.agentsHint, style: theme.faint })
  const running = model.run !== null && model.run.state !== 'waitingApproval'
  const hint = running ? 'esc to stop' : (model.look.hint ?? KeyHelp.footerText(KeyHelp.footer(model, Math.max(0, limit - column - 3))))
  if (hint !== '') pieces.push({ text: hint, style: theme.faint })
  for (const piece of pieces) {
    if (column >= limit) break
    const first = column === rect.x + 2
    const end = Canvas.put(screen, column, rect.y, first ? piece.text : ` · ${piece.text}`, piece.style, limit)
    if (piece.action !== undefined && end > column + (first ? 0 : 3))
      hits.push({
        rect: { x: column + (first ? 0 : 3), y: rect.y, width: Math.max(0, end - column - (first ? 0 : 3)), height: 1 },
        target: { _tag: 'Affordance', action: piece.action },
      })
    column = end
  }
  if (warning !== null && warningAt !== null) Canvas.put(screen, warningAt, rect.y, warning, theme.muted, right)
}

/** The status line's entries now: the command's line, else the configured items, else the default items. */
const statusEntries = (model: Model): ReadonlyArray<StatusLineEntry> => {
  const session = TuiStatusLine.session(model)
  const setting = model.statusLine
  if (setting?.command !== undefined) {
    if (model.statusLineResult?._tag === 'Text') return [{ id: 'command', text: model.statusLineResult.text, tone: null, plugin: false }]
    if (model.statusLineResult?._tag === 'Failed')
      return [
        ...StatusLine.render({ setting: { items: setting.items }, session, pluginItems: model.statusItems }),
        { id: 'statusline-hint', text: model.statusLineResult.hint, tone: 'warning', plugin: false },
      ]
    return StatusLine.render({ setting: { items: setting.items }, session, pluginItems: model.statusItems })
  }
  return StatusLine.render({ setting, session, pluginItems: model.statusItems })
}

/**
 * The two footer rows the look draws instead of the bar (`tui.look.status: lines`): the status line items' bare values
 * joined by ` · ` (`gpt-5.5 default · ~/demo`), then the look's hint, or `esc to stop` while a turn runs. The mode
 * leads the hint row only when the look's `modeLabels` names it.
 */
const drawFooterLines = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>) => {
  const right = rect.x + rect.width
  const values = statusEntries(model)
    .map(entry => entry.value ?? entry.text)
    .join(' · ')
  if (values !== '') Canvas.put(screen, rect.x + 2, rect.y, Text.truncate(values, Math.max(1, rect.width - 3)), theme.muted, right)
  if (rect.height < 2) return
  drawFooter(screen, { ...rect, y: rect.y + 1, height: 1 }, model, theme, hits, true)
}

const drawStatus = (screen: Screen, rect: Rect, model: Model, theme: Theme, hits: Array<Hit>) => {
  if (rect.height <= 0) return
  if (Look.lines(model.look)) return drawFooterLines(screen, rect, model, theme, hits)
  if (Look.footer(model.look)) return drawFooter(screen, rect, model, theme, hits)
  Canvas.fill(screen, rect, theme.statusBar)
  const bar = (style: Style): Style => ({ ...style, bg: theme.statusBar.bg, ...(theme.statusBar.inverse === true ? { inverse: true } : {}) })
  let column = rect.x
  const put = (chip: StatusChip): void => {
    const end = Canvas.put(screen, column, rect.y, chip.text, chip.style, rect.x + rect.width)
    if (chip.action !== null && end > column)
      hits.push({ rect: { x: column, y: rect.y, width: end - column, height: 1 }, target: { _tag: 'Affordance', action: chip.action } })
    column = end
  }
  const label = TuiStatusLine.runLabel(model)
  const entries = statusEntries(model)
  const core = new Set(['place', 'status', 'model', 'mode', 'pairing', 'notice', 'statusline-hint'])
  const standing: Array<StatusChip> = []
  const metrics: Array<StatusChip> = []
  for (const entry of entries) {
    const action = statusAction(entry.id)
    const style = statusChipStyle(entry, theme, bar, theme[label.style])
    const chip: StatusChip = { text: ` ${entry.text} `, style, action }
    if (core.has(entry.id)) standing.push(chip)
    else metrics.push(chip)
  }
  for (const chip of standing) put(chip)
  // The numbers come next and only while the keys of what the user is doing keep their room: a metric that hides the
  // way out is worth less than the hint it displaced.
  const hintText = (room: number) => {
    const shown = KeyHelp.footer(model, Math.max(0, room))
    return { shown, text: shown.length === 0 ? '' : KeyHelp.footerText(shown) }
  }
  // The plugins' status items are entries like any other: the budget, the context share, the web status bar's items,
  // in the same words. The line stops at the first that does not fit, so a warning or a danger is drawn before the
  // rest: on 80 columns a count must not push "budget 100%" off.
  // Items the person chose (`tui.statusLine`) are what they asked to see: they come before the key hints, which take
  // what room is left. Unset, the hints keep theirs and the numbers fill the rest.
  const chosen = model.statusLine !== null
  for (const chip of metrics) {
    const reserved = chosen ? 0 : Text.width(hintText(rect.x + rect.width - column - 2).text) + 1
    if (column + Text.width(chip.text) > rect.x + rect.width - 1 - reserved) break
    put(chip)
  }
  const { shown, text: keys } = hintText(rect.x + rect.width - column - 2)
  if (shown.length === 0 || keys === '') return
  const startX = rect.x + rect.width - Text.width(keys) - 1
  Canvas.put(screen, startX, rect.y, keys, theme.statusBar)
  // A group that spells one key is a target too: a click presses it, so the footer lists what a click does.
  for (const span of KeyHelp.spans(shown)) {
    if (KeyHelp.press(span.keys) === null) continue
    hits.push({ rect: { x: startX + span.at, y: rect.y, width: Text.width(span.text), height: 1 }, target: { _tag: 'Hint', keys: span.keys } })
  }
}

const overlayRect = (model: Model, wanted: { readonly width: number; readonly height: number }): Rect => {
  const width = Math.min(wanted.width, model.width - 4)
  const height = Math.min(wanted.height, model.height - 3)
  return { x: Math.floor((model.width - width) / 2), y: Math.max(1, Math.floor((model.height - 1 - height) / 3)), width, height }
}

/** A drawn row: what a list needs, so the palette's rows and the `@` menu's own shape both fit. */
interface ListRow {
  readonly label: string
  readonly detail: string
}

/** The two columns before a row's label: the selection arrow, or its absence. */
const rowMark = 2

/**
 * Redraws the characters of `label` that `query` matched in the accent style, over the row already drawn: the row says
 * why it is in the list, not only that it is. `x` is where the label starts and `width` how far it may draw.
 */
const drawMatches = (screen: Screen, x: number, y: number, width: number, label: string, query: string, base: Style, theme: Theme) => {
  const positions = Fuzzy.positions(query, label)
  if (positions === null || positions.length === 0) return
  const matched = new Set(positions)
  const style = { ...base, ...theme.accent }
  let column = x
  let offset = 0
  for (const grapheme of Text.graphemes(label)) {
    const graphemeWidth = Text.graphemeWidth(grapheme)
    if (column + graphemeWidth > x + width) break
    if (matched.has(offset)) Canvas.put(screen, column, y, grapheme, style, x + width)
    column += graphemeWidth
    offset += grapheme.length
  }
}

const drawList = <Entry extends ListRow>(
  screen: Screen,
  rect: Rect,
  rows: ReadonlyArray<Entry>,
  index: number,
  theme: Theme,
  hits: Array<Hit>,
  list: 'overlay' | 'slash' | 'mention' = 'overlay',
  /** What the user typed to narrow the list: the letters it matched are drawn in the accent style. */
  query = '',
  empty = 'nothing matches',
  /** Borderless rows on the screen's own background, as the Codex CLI draws its bottom pane and command list. */
  plain = false,
) => {
  const visible = rect.height
  const start = Math.max(0, index - visible + 1)
  rows.slice(start, start + visible).forEach((row, offset) => {
    const y = rect.y + offset
    hits.push({ rect: { x: rect.x, y, width: rect.width, height: 1 }, target: { _tag: 'Row', list, index: start + offset } })
    const active = start + offset === index
    const base = active ? theme.selected : plain ? theme.text : theme.overlay
    const labelWidth = Math.min(Math.max(...rows.map(entry => Text.width(entry.label)), 10) + 2, Math.floor(rect.width * 0.55))
    Canvas.put(screen, rect.x, y, Text.fit(`${active ? '›' : ' '} ${row.label}`, labelWidth), base)
    drawMatches(screen, rect.x + rowMark, y, labelWidth - rowMark, row.label, query, base, theme)
    Canvas.put(
      screen,
      rect.x + labelWidth,
      y,
      Text.fit(` ${row.detail}`, rect.width - labelWidth),
      active ? theme.selected : plain ? theme.faint : { ...theme.overlay, ...theme.faint, bg: theme.overlay.bg },
    )
  })
  if (rows.length === 0) Canvas.put(screen, rect.x, rect.y, `  ${empty}`, plain ? theme.faint : { ...theme.overlay, ...theme.faint, bg: theme.overlay.bg })
}

const drawQueryLine = (screen: Screen, rect: Rect, prompt: string, field: Field, theme: Theme): Cursor => {
  const text = `${prompt}${field.text}`
  Canvas.put(screen, rect.x, rect.y, Text.fit(text, rect.width), theme.overlay)
  const caret = Math.min(rect.width - 1, Text.width(prompt) + Text.width(field.text.slice(0, field.caret)))
  return { x: rect.x + caret, y: rect.y }
}

/** Fills an overlay's box and records it as the overlay's area (a press outside it closes the overlay). */
const overlayBox = (screen: Screen, rect: Rect, theme: Theme, hits: Array<Hit>) => {
  Canvas.fill(screen, rect, theme.overlay)
  hits.push({ rect, target: { _tag: 'Overlay' } })
}

/** What an overlay drew: where its caret goes when it types, and the rectangle it owns (`null` when none is open). */
interface OverlayDraw {
  readonly cursor: Cursor | undefined
  readonly rect: Rect | null
  /** Borderless bottom-pane rows: the frame behind stays as it is, so no scrim dims the transcript. */
  readonly plain?: boolean
}

/** The palette and the picker: a query line over a list of rows, in one box. */
const drawRowsOverlay = (options: {
  readonly screen: Screen
  readonly model: Model
  readonly theme: Theme
  readonly hits: Array<Hit>
  readonly overlay: { readonly query: Field; readonly index: number }
  readonly rows: ReadonlyArray<Row<unknown>>
  readonly title: string
}): OverlayDraw => {
  const { screen, model, theme, hits, overlay, rows } = options
  const rect = overlayRect(model, { width: 76, height: Math.min(18, Math.max(6, rows.length + 3)) })
  overlayBox(screen, rect, theme, hits)
  Canvas.box(screen, rect, theme.focusBorder, options.title)
  const inner = { x: rect.x + 2, y: rect.y + 1, width: rect.width - 4, height: rect.height - 3 }
  const cursor = drawQueryLine(screen, { ...inner, height: 1 }, '› ', overlay.query, theme)
  drawList(screen, { ...inner, y: inner.y + 1, height: inner.height }, rows, overlay.index, theme, hits, 'overlay', overlay.query.text)
  return { cursor, rect }
}

/** One row of a borderless bottom-pane picker. */
interface BottomRow {
  readonly label: string
  readonly detail: string
}

/**
 * A picker as the Codex CLI draws its bottom pane (`tui.look.overlay: bottom`): borderless rows from the bottom of the
 * screen with their numbers, `›` on the marked row, the title and its words above and the keys under them.
 */
const drawBottomPicker = (options: {
  readonly screen: Screen
  readonly model: Model
  readonly theme: Theme
  readonly hits: Array<Hit>
  readonly title?: string
  readonly description?: ReadonlyArray<string>
  readonly rows: ReadonlyArray<BottomRow>
  readonly index: number
  readonly before?: ReadonlyArray<string>
  readonly hint: string
  /** `1. row` and `› 1. row` on each row; false draws plain rows (`Copy whole response`), as the `/copy` list does. */
  readonly numbered?: boolean
  /** A blank row between the rows and the hint, as the `/feedback` picker has. */
  readonly spacer?: boolean
}): OverlayDraw => {
  const { screen, model, theme, hits, rows, index } = options
  const numbered = options.numbered ?? true
  const lines: Array<{ readonly text: string; readonly style: Style; readonly row?: number }> = []
  if (options.title !== undefined) {
    lines.push({ text: `  ${options.title}`, style: theme.heading })
    lines.push({ text: '', style: theme.text })
    lines.push({ text: '', style: theme.text })
  }
  for (const text of options.description ?? []) lines.push({ text: `  ${text}`, style: theme.muted })
  if ((options.description ?? []).length > 0) lines.push({ text: '', style: theme.text })
  const labelWidth = Math.min(Math.max(...rows.map(row => Text.width(row.label)), 4) + 2, Math.floor(model.width * 0.55))
  rows.forEach((row, at) => {
    const active = at === index
    const pad = ' '.repeat(Math.max(2, labelWidth - Text.width(row.label)))
    const text = numbered
      ? `${active ? '›' : ' '} ${at + 1}. ${row.label}${pad}${row.detail}`
      : `${rows.length > 1 ? (active ? '›' : ' ') : ' '} ${row.label}${row.detail === '' ? '' : `${pad}${row.detail}`}`
    lines.push({ text, style: active ? theme.selected : theme.text, row: at })
  })
  if ((options.before ?? []).length > 0) {
    lines.push({ text: '', style: theme.text })
    for (const text of options.before ?? []) lines.push({ text: `  ${text}`, style: theme.muted })
  }
  if (options.spacer === true) lines.push({ text: '', style: theme.text })
  lines.push({ text: `  ${options.hint}`, style: theme.faint })
  const shown = lines.slice(Math.max(0, lines.length - model.height))
  const rect: Rect = { x: 0, y: model.height - shown.length, width: model.width, height: shown.length }
  Canvas.fill(screen, rect, theme.text)
  hits.push({ rect, target: { _tag: 'Overlay' } })
  shown.forEach((entry, offset) => {
    const y = rect.y + offset
    if (entry.row !== undefined) {
      Canvas.put(screen, 0, y, Text.fit(entry.text, model.width), entry.style, model.width - 1)
      hits.push({ rect: { x: 0, y, width: model.width, height: 1 }, target: { _tag: 'Row', list: 'overlay', index: entry.row } })
    } else Canvas.put(screen, 0, y, Text.truncate(entry.text, model.width), entry.style, model.width - 1)
  })
  return { cursor: undefined, rect, plain: true }
}

const drawOverlay = (screen: Screen, model: Model, theme: Theme, hits: Array<Hit>): OverlayDraw => {
  const overlay = model.overlay
  return Match.valueTags(overlay, {
    None: (): OverlayDraw => ({ cursor: undefined, rect: null }),
    // The short model list draws in the transcript, where the card goes (`Timeline`), never over it.
    ModelMenu: (): OverlayDraw => ({ cursor: undefined, rect: null }),
    Palette: (overlay): OverlayDraw =>
      drawRowsOverlay({ screen, model, theme, hits, overlay, rows: Lists.palette(model, overlay.query.text), title: 'palette' }),
    Picker: (overlay): OverlayDraw =>
      drawRowsOverlay({
        screen,
        model,
        theme,
        hits,
        overlay,
        rows: Lists.picker(model, overlay.query.text),
        title: overlay.pending === undefined ? 'agent · model' : `${overlay.pending.label} · choose a model`,
      }),
    StatusLinePicker: (overlay): OverlayDraw => {
      const rows = Lists.statusLinePicker(model, overlay.target, overlay.selected)
      if (Look.bottom(model.look))
        return drawBottomPicker({
          screen,
          model,
          theme,
          hits,
          rows,
          index: overlay.index,
          title: overlay.target === 'statusLine' ? 'Configure Status Line' : 'Configure Terminal Title',
          description: [
            overlay.target === 'statusLine' ? 'Select which items to display in the status line.' : 'Select which items to display in the terminal title.',
          ],
          hint: Look.pickerHint(model.look),
        })
      const rect = overlayRect(model, { width: 76, height: Math.min(18, Math.max(6, rows.length + 2)) })
      overlayBox(screen, rect, theme, hits)
      Canvas.box(screen, rect, theme.focusBorder, `${overlay.target === 'statusLine' ? 'status line' : 'terminal title'} items · space toggles · enter saves`)
      drawList(screen, { x: rect.x + 2, y: rect.y + 1, width: rect.width - 4, height: rect.height - 2 }, rows, overlay.index, theme, hits, 'overlay')
      return { cursor: undefined, rect }
    },
    TuiModePicker: (overlay): OverlayDraw => {
      const rows = Lists.tuiModePicker(model)
      const note = model.look.modeNote ?? 'applies on the next launch · launch overrides still apply'
      if (Look.bottom(model.look))
        return drawBottomPicker({
          screen,
          model,
          theme,
          hits,
          rows,
          index: overlay.index,
          title: 'TUI mode for next launch',
          before: [note],
          hint: Look.pickerHint(model.look),
        })
      const rect = overlayRect(model, { width: 76, height: 5 })
      overlayBox(screen, rect, theme, hits)
      Canvas.box(screen, rect, theme.focusBorder, 'TUI mode for next launch')
      drawList(screen, { x: rect.x + 2, y: rect.y + 1, width: rect.width - 4, height: 2 }, rows, overlay.index, theme, hits, 'overlay')
      Canvas.put(
        screen,
        rect.x + 2,
        rect.y + 3,
        Text.truncate(note, rect.width - 4),
        { ...theme.overlay, ...theme.muted, bg: theme.overlay.bg },
        rect.x + rect.width - 2,
      )
      return { cursor: undefined, rect }
    },
    CopyPicker: (overlay): OverlayDraw =>
      drawBottomPicker({
        screen,
        model,
        theme,
        hits,
        rows: overlay.rows,
        index: overlay.index,
        hint: Look.copyHint(model.look),
        numbered: false,
      }),
    FeedbackPicker: (overlay): OverlayDraw =>
      drawBottomPicker({
        screen,
        model,
        theme,
        hits,
        rows: Lists.feedbackPicker(),
        index: overlay.index,
        title: 'How was this?',
        hint: Look.pickerHint(model.look),
        spacer: true,
      }),
    Dialog: (overlay): OverlayDraw => {
      // A request asked as data: the title on the border, the body wrapped under it, and one row of buttons -- Cancel
      // first, then the request's own choices, the one holding the keys inverted. Never wider than 60 cells, so a box on
      // a wide terminal still reads as a question rather than as a page.
      const request = overlay.dialog.request
      const body = request.body === undefined ? [] : Text.wrap(dialogBodyText(request.body), Math.min(60, model.width - 4) - 4)
      const rect = overlayRect(model, { width: 60, height: Math.max(4, body.length + 3) })
      overlayBox(screen, rect, theme, hits)
      Canvas.box(screen, rect, theme.focusBorder, request.title)
      const inner = { x: rect.x + 2, width: rect.width - 4 }
      body
        .slice(0, Math.max(0, rect.height - 3))
        .forEach((row, index) =>
          Canvas.put(
            screen,
            inner.x,
            rect.y + 1 + index,
            Text.fit(row, inner.width),
            { ...theme.overlay, ...theme.muted, bg: theme.overlay.bg },
            inner.x + inner.width,
          ),
        )
      const buttons = [{ id: 'cancel', label: request.cancelLabel ?? 'Cancel', tone: 'default' as const }, ...request.choices]
      const focused = Math.min(overlay.focus, buttons.length - 1)
      let column = inner.x
      buttons.forEach((button, index) => {
        if (column > inner.x) column += 1
        // A destructive choice is drawn in the warning colour, so the danger is visible before the label is read.
        const style = index === focused ? theme.selected : button.tone === 'danger' ? { ...theme.overlay, ...theme.warn } : theme.overlay
        column = Canvas.put(screen, column, rect.y + rect.height - 2, Text.truncate(`[ ${button.label} ]`, inner.width), style, inner.x + inner.width)
      })
      return { cursor: null, rect }
    },
    Help: (overlay): OverlayDraw => {
      // The rectangle is as tall as the page it holds, and never taller than the terminal: four rows of keys under a
      // full-height box hide the screen they describe, while a page longer than a short terminal still fills it and
      // scrolls (60×20 keeps its last rows instead of losing them).
      const most = model.height - 3
      // A page counted at the tallest height it could take, so the rectangle can shrink to it: the second read gets the
      // height the rectangle settled on, and the rows it slices are the ones drawn.
      const counted = KeyHelp.page(model, overlay.page, Math.max(1, most - 2), overlay.scroll)
      const rect = overlayRect(model, { width: 96, height: counted.rows.length + 2 })
      overlayBox(screen, rect, theme, hits)
      const rows = rect.height - 2
      const help = KeyHelp.page(model, overlay.page, rows, overlay.scroll)
      // A description the rectangle cannot hold ends in `…`, so a rule the page cannot finish reads as unfinished
      // instead of as a shorter rule cut mid-word.
      const whatWidth = rect.width - 4 - KeyHelp.keysWidth
      Canvas.box(screen, rect, theme.focusBorder, `keys · ${help.title}`)
      help.rows.forEach((entry, index) => {
        Canvas.put(screen, rect.x + 2, rect.y + 1 + index, Text.fit(entry.keys, KeyHelp.keysWidth), { ...theme.overlay, bold: true }, rect.x + rect.width - 1)
        Canvas.put(screen, rect.x + 2 + KeyHelp.keysWidth, rect.y + 1 + index, Text.truncate(entry.what, whatWidth), theme.overlay, rect.x + rect.width - 2)
      })
      return { cursor: null, rect }
    },
    OpForm: (overlay): OverlayDraw => {
      const rect = overlayRect(model, { width: 76, height: 12 })
      overlayBox(screen, rect, theme, hits)
      Canvas.box(screen, rect, theme.focusBorder, overlay.tool.operation)
      const inner = { x: rect.x + 2, width: rect.width - 4 }
      const description = Text.wrap(overlay.tool.description, inner.width).slice(0, rect.height - 6)
      description.forEach((row, index) => Canvas.put(screen, inner.x, rect.y + 1 + index, row, { ...theme.overlay, ...theme.muted, bg: theme.overlay.bg }))
      const inputY = rect.y + rect.height - 4
      const cursor = drawQueryLine(screen, { x: inner.x, y: inputY, width: inner.width, height: 1 }, 'input › ', overlay.input, theme)
      const footer = overlay.confirming
        ? `${overlay.tool.operation} is destructive: enter again to run it`
        : `${overlay.tool.kind}${overlay.tool.readOnly ? ' · read-only' : ''} · enter runs · esc closes`
      Canvas.put(
        screen,
        inner.x,
        rect.y + rect.height - 2,
        Text.truncate(footer, inner.width),
        overlay.confirming ? { ...theme.overlay, ...theme.warn, bg: theme.overlay.bg } : theme.overlay,
      )
      return { cursor, rect }
    },
    Screen: (overlay): OverlayDraw => {
      const spec = ScreenRegistry.of(overlay.id)
      const sections = ScreenSpecs.sections(overlay.rows)
      const section = sections[overlay.section] ?? sections[0] ?? ''
      const rect = overlayRect(model, { width: 90, height: Math.min(22, Math.max(7, overlay.rows.length + 4)) })
      overlayBox(screen, rect, theme, hits)
      Canvas.box(screen, rect, theme.focusBorder, `${spec?.title ?? overlay.id}${section === '' ? '' : ` · ${section}`} · ${overlay.rows.length}`)
      const inner = { x: rect.x + 2, y: rect.y + 1, width: rect.width - 4, height: rect.height - 3 }
      // A screen that declares a filter keeps a line above its rows: the query in it, or the key that starts one.
      const filter = spec?.filter
      const list = filter === undefined ? inner : { x: inner.x, y: inner.y + 1, width: inner.width, height: inner.height - 1 }
      const cursor = filter !== undefined && overlay.filtering ? drawQueryLine(screen, inner, '/ ', overlay.query, theme) : null
      // A filter line with nothing in it is a hint, not content: it fades, and the query reads as the list's own line.
      if (filter !== undefined && !overlay.filtering) {
        const line = overlay.query.text === '' ? '/ filter' : `/ ${overlay.query.text}`
        const style = overlay.query.text === '' ? { ...theme.overlay, ...theme.faint, bg: theme.overlay.bg } : theme.overlay
        Canvas.put(screen, inner.x, inner.y, Text.fit(line, inner.width), style)
      }
      const rows: ReadonlyArray<Row<number>> = overlay.rows.map((row, index) => ({ key: row.key, label: row.label, detail: row.detail, action: index }))
      // A failure's recovery path is a hint, and a hint is longer than the footer: it wraps over the rows above the keys
      // instead of being cut mid-command (a command a person cannot read is a dead end). The list leaves it that room.
      const errorRows = overlay.error === '' ? [] : Text.wrap(` ! ${overlay.error}`, inner.width)
      // An armed key says what it is about to do when its screen words it (the page and the expiry a Reset gives), so the
      // second press is a decision, not a guess. It wraps above the keys like a failure; a question the row cannot answer
      // falls back to the key alone.
      const armed = overlay.confirming
      const armedRow = armed === null ? undefined : overlay.rows.find(row => row.key === armed.row)
      const asked =
        armed === null || armedRow === undefined
          ? ''
          : askOf(
              spec?.actions.find(action => action.key === armed.action),
              armedRow,
            )
      const askRows = asked === '' ? [] : Text.wrap(asked, inner.width)
      // A screen that filters spends its first inner row on the query line: the list gets what is left, or its last row
      // draws one row below the box and a reader who pressed down to the end sees nothing move.
      const rowsTop = inner.height - (filter === undefined ? 0 : 1) - errorRows.length - askRows.length
      // An empty list says what fills it: the screen's own sentence names the key or command, where a kept query that
      // matched nothing keeps the list's own line instead of promising that nothing exists yet.
      const narrowed = overlay.query.text.trim() !== ''
      const emptyLine = overlay.loading ? 'loading…' : spec?.empty !== undefined && !narrowed ? spec.empty : 'nothing yet'
      drawList(screen, { ...list, height: Math.max(1, rowsTop) }, rows, overlay.index, theme, hits, 'overlay', '', emptyLine)
      const footer = rect.y + rect.height - 2
      errorRows.forEach((row, index) =>
        Canvas.put(screen, inner.x, footer - errorRows.length + index, row, { ...theme.overlay, ...theme.error, bg: theme.overlay.bg }),
      )
      askRows.forEach((row, index) =>
        Canvas.put(screen, inner.x, footer - errorRows.length - askRows.length + index, row, { ...theme.overlay, ...theme.warn, bg: theme.overlay.bg }),
      )
      // With no row to act on, the footer offers only the keys that run without one (a create form, a wider read); a key
      // that reads the picked row has nothing to read, so it is not promised. A row action that does not apply to the row
      // under the cursor is not offered either: no pointless key to press.
      const current = overlay.rows[overlay.index]
      const offered =
        current === undefined
          ? (spec?.actions ?? []).filter(action => action.input.length === 0)
          : (spec?.actions ?? []).filter(action => action.appliesTo?.(current) ?? true)
      const actions = offered.map(action => `[${ScreenSpecs.keyLabel(action.key)}] ${action.label}${action.confirm ? ' twice' : ''}`).join('  ')
      const footerText = overlay.filtering
        ? 'type to narrow · enter keeps it · esc clears'
        : overlay.confirming !== null
          ? `press ${overlay.confirming.action} again to run it · any other key cancels`
          : `${actions === '' ? '' : `${actions}  `}${filter === undefined ? '' : '[/] filter  '}[esc] close`
      Canvas.put(
        screen,
        inner.x,
        footer,
        Text.fit(footerText, inner.width),
        overlay.confirming === null ? { ...theme.overlay, ...theme.muted, bg: theme.overlay.bg } : { ...theme.overlay, ...theme.warn, bg: theme.overlay.bg },
      )
      if (overlay.error !== '' && errorRows.length === 0)
        Canvas.put(screen, inner.x, footer, Text.fit(` ! ${overlay.error}`, inner.width), { ...theme.overlay, ...theme.error, bg: theme.overlay.bg })
      return { cursor, rect }
    },
    OpResult: (overlay): OverlayDraw => {
      const rect = overlayRect(model, { width: 90, height: model.height - 4 })
      overlayBox(screen, rect, theme, hits)
      const rows = Results.layout(model, overlay).rows
      const width = rect.width - 4
      const visible = rect.height - 3
      // A following log shows its newest lines; anywhere else the scroll is what the reader moved to.
      const start = overlay.follow ? Results.tail(rows.length, visible) : Math.min(Math.max(0, overlay.scroll), Math.max(0, rows.length - visible))
      const title = `${overlay.operation}${overlay.isError ? ' failed' : ''}${overlay.pollMs > 0 ? (overlay.follow ? ' · following' : ' · paused') : ''}`
      Canvas.box(screen, rect, overlay.isError ? theme.error : theme.focusBorder, title)
      rows
        .slice(start, start + visible)
        .forEach((row, index) =>
          Canvas.put(screen, rect.x + 2, rect.y + 1 + index, Text.fit(row.text, width), rowStyle(overlay.isError, row.kind, theme), rect.x + rect.width - 2),
        )
      Canvas.put(
        screen,
        rect.x + 2,
        rect.y + rect.height - 2,
        Text.fit(resultFooter(overlay), width),
        { ...theme.overlay, ...theme.muted, bg: theme.overlay.bg },
        rect.x + rect.width - 2,
      )
      return { cursor: null, rect }
    },
  })
}

/**
 * A patch row's look: additions green and removals red, the same row also carrying its `+`/`-` glyph, so a monochrome
 * terminal reads the diff from the signs. Anything else keeps the overlay's own text color.
 */
const rowStyle = (isError: boolean, kind: ResultRow['kind'], theme: Theme) => {
  if (isError) return { ...theme.overlay, ...theme.error }
  switch (kind) {
    case 'add':
      return { ...theme.overlay, ...theme.ok }
    case 'remove':
      return { ...theme.overlay, ...theme.error }
    case 'hunk':
      return { ...theme.overlay, ...theme.accent }
    case 'file':
      return { ...theme.overlay, ...theme.heading }
    default:
      return theme.overlay
  }
}

/** What the result view's own keys do, and where a following or paused log stands: only the keys that apply. */
const resultFooter = (overlay: Extract<Overlay, { _tag: 'OpResult' }>): string => {
  const keys = ['↑↓ scroll', ...(overlay.patch ? ['n/N hunk'] : []), 'c copy', '[esc] close']
  if (overlay.pollMs === 0) return keys.join(' · ')
  return `${overlay.follow ? 'following' : 'paused'} · f ${overlay.follow ? 'pause' : 'follow'} · ${keys.join(' · ')}`
}

/** The slash completion list, drawn over the timeline's bottom edge right above the composer, and the box it took. */
const drawSlash = (screen: Screen, composer: Rect, model: Model, theme: Theme, hits: Array<Hit>): Rect | null => {
  if (!Slash.isOpen(model)) return null
  const rows = Slash.rows(model)
  if (Look.bottom(model.look)) {
    // Borderless rows right above the composer, as the Codex CLI's command popup.
    const height = Math.min(Math.max(1, rows.length), 8, Math.max(1, composer.y - 1))
    const rect: Rect = { x: composer.x, y: composer.y - height, width: composer.width, height }
    Canvas.fill(screen, rect, theme.text)
    hits.push({ rect, target: { _tag: 'Overlay' } })
    drawList(screen, rect, rows, model.slash.index, theme, hits, 'slash', Slash.queryOf(model.composer.text) ?? '', 'nothing matches', true)
    return rect
  }
  const height = Math.min(Math.max(1, rows.length), 8, Math.max(1, composer.y - 2)) + 2
  const rect: Rect = { x: composer.x, y: composer.y - height, width: Math.min(composer.width, 78), height }
  overlayBox(screen, rect, theme, hits)
  Canvas.box(screen, rect, theme.focusBorder, `commands ${rows.length}`)
  drawList(
    screen,
    { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 },
    rows,
    model.slash.index,
    theme,
    hits,
    'slash',
    Slash.queryOf(model.composer.text) ?? '',
  )
  return rect
}

/**
 * The composer's `@` menu, drawn where the slash list sits: the files of the thread's workspace, the other threads and
 * the agents, the active row marked. The border says how many rows there are, or what could not be listed.
 */
const drawMentions = (screen: Screen, composer: Rect, model: Model, theme: Theme, hits: Array<Hit>): Rect | null => {
  if (!MentionsMenu.isOpen(model)) return null
  const rows = MentionsMenu.rows(model)
  const height = Math.min(Math.max(1, rows.length), 8, Math.max(1, composer.y - 2)) + 2
  const rect: Rect = { x: composer.x, y: composer.y - height, width: Math.min(composer.width, 78), height }
  overlayBox(screen, rect, theme, hits)
  const title = model.mentions.error === '' ? `mentions ${rows.length}` : `mentions · ${model.mentions.error}`
  Canvas.box(screen, rect, theme.focusBorder, title)
  drawList(screen, { x: rect.x + 1, y: rect.y + 1, width: rect.width - 2, height: rect.height - 2 }, rows, model.mentions.index, theme, hits, 'mention')
  return rect
}

/** The whole frame for a model: pure, so a test renders any state at any size without a terminal. */
export const view = (drawn: Model, theme: Theme): Frame => {
  const screen = Canvas.create(drawn.width, drawn.height)
  const layout = Layout.of(drawn)
  // The frame draws and dispatches on the focus the size can actually give a key (`pane-policy.ts`).
  const model: Model = layout.focus === drawn.focus ? drawn : { ...drawn, focus: layout.focus }
  const regions: Array<FrameRegion> = []
  if (layout.tooSmall) {
    const message = Text.truncate(`need ${Layout.minimum.width}×${Layout.minimum.height}, have ${model.width}×${model.height}`, model.width)
    const x = Math.max(0, Math.floor((model.width - Text.width(message)) / 2))
    const y = Math.floor(model.height / 2)
    Canvas.put(screen, x, y, message, theme.warn)
    named(regions, 'tui.too-small', { x, y, width: Text.width(message), height: 1 })
    return { screen, cursor: null, hits: [], regions }
  }
  const hits: Array<Hit> = []
  if (layout.sidebar !== null) {
    drawSidebar(screen, layout.sidebar, model, theme, hits)
    named(regions, 'tui.sidebar', layout.sidebar)
  }
  drawTimeline(screen, layout.timeline, model, theme, hits)
  named(regions, 'tui.timeline', layout.timeline)
  if (layout.card !== null) {
    drawThreadCard(screen, layout.card, model, theme)
    named(regions, 'tui.thread.card', layout.card, [Layout.threadCard(model)?.id ?? coreItemOf('tui.thread.card')])
  }
  if (layout.above !== null) {
    const suggested = Layout.suggestions(model)
    if (suggested.length > 0) drawSuggestions(screen, layout.above, model, theme, hits)
    else drawAboveCards(screen, layout.above, model, theme)
    named(
      regions,
      'tui.composer.above',
      layout.above,
      suggested.length > 0 ? [...new Set(suggested.map(row => row.source))] : Layout.aboveCards(model).map(card => card.id),
    )
  }
  const composerCursor = drawComposer(screen, layout.composer, model, theme, hits)
  named(regions, 'tui.composer', layout.composer)
  const slash = drawSlash(screen, layout.composer, model, theme, hits)
  if (slash !== null) named(regions, 'tui.slash', slash)
  const mentions = drawMentions(screen, layout.composer, model, theme, hits)
  if (mentions !== null) named(regions, 'tui.mentions', mentions)
  drawStatus(screen, layout.status, model, theme, hits)
  named(regions, 'tui.status', layout.status, [coreItemOf('tui.status'), ...model.statusItems.map(item => item.id)])
  const overlay = drawOverlay(screen, model, theme, hits)
  if (overlay.rect !== null) named(regions, 'tui.overlay', overlay.rect)
  // An overlay owns the screen: the frame it sits on steps back instead of showing through around it.
  if (overlay.rect !== null && overlay.plain !== true) Canvas.scrim(screen, overlay.rect, layout.status.y)
  const overlayCursor = overlay.cursor
  const searchCursor =
    model.sidebar.searching && model.focus === 'sidebar' && layout.sidebar !== null && overlayCursor === undefined
      ? {
          x: layout.sidebar.x + 3 + Math.min(layout.sidebar.width - 5, Text.graphemes(model.sidebar.query.text.slice(0, model.sidebar.query.caret)).length),
          y: layout.sidebar.y + 1,
        }
      : null
  return { screen, cursor: overlayCursor !== undefined ? overlayCursor : (searchCursor ?? composerCursor), hits, regions }
}
