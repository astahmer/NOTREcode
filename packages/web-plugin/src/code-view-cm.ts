import { codeFolding, foldGutter, foldKeymap, foldService } from '@codemirror/language'
import { Chunk, getChunks, goToNextChunk, goToPreviousChunk, mergeViewSiblings, MergeView, uncollapseUnchanged, unifiedMergeView } from '@codemirror/merge'
import { openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { EditorSelection, EditorState, type Extension, type Range, RangeSetBuilder, StateEffect, StateField, Text } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
  keymap,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view'
import { Effect, Stream } from 'effect'
import { Highlight, type Token } from './highlight.ts'
import { toneClasses } from './highlight-tones.ts'
import { HighlightOffThread } from './highlight-off-thread.ts'

/**
 * The CodeMirror 6 side of the code view, its own lazy chunk (`code-view.ts` imports it on first draw): a read-only
 * editor, or `@codemirror/merge`'s side-by-side `MergeView` and its `unifiedMergeView`, with line numbers, folding by
 * indentation and the search panel. The code viewer and the Review panel both draw with it (golden rule 15). Colours
 * come from the page's one highlighter (shiki, in a worker, visible lines first: `highlight-off-thread.ts`) as mark
 * decorations: no Lezer grammar ships, so the file's colours match every other code block on the page. Lines that carry
 * a comment are marked, and `c` asks the caller to comment on the cursor's line.
 */

/** Where a click landed: a side, a 1-based line and a column in UTF-16 units (string index + 1), as LSP counts them. */
export interface Place {
  readonly side: 'base' | 'head'
  readonly line: number
  readonly col: number
}

/** A click: its place, and where its word starts in px from the code area's top-left corner. */
export interface Click extends Place {
  readonly x: number
  readonly y: number
  /** It landed on a word (a name to ask about), not on blank space or punctuation. */
  readonly word: boolean
  /** Cmd or Ctrl was held: the reader asks to jump (VS Code's Cmd-click to the definition). */
  readonly jump: boolean
}

/** A line that carries a comment: drawn with a mark in the gutter's colour, `outdated` when its anchor was lost. */
export interface CodeMark {
  readonly side: 'base' | 'head'
  readonly line: number
}

export interface CodeDoc {
  readonly path: string
  /** Null: that side has no such file (an added file's base, a deleted file's head, a source without a base). */
  readonly base: string | null
  readonly head: string | null
  readonly layout: 'split' | 'unified'
  /** Unchanged runs fold into a "N unchanged lines" bar, as a review reads. */
  readonly collapse: boolean
  /** Files over this many bytes stay plain text (the code viewer's `highlightMaxBytes`). */
  readonly highlightMax: number
  /** The phone head's row height in px; code and diff rows, the hunk header and the fade read from this. */
  readonly rowHeight?: number
  /** One file shown as text, not a diff (the viewer's `File` source): the phone density keeps it scrolling sideways. */
  readonly plain?: boolean
  /** Long lines wrap at the pane's edge at any width (the Review panel's Wrap); a diff in the phone density (`rowHeight`) always does. */
  readonly wrap?: boolean
}

export interface CodeCallbacks {
  readonly onPlace: (place: Click) => void
  /** `c` on a line: the caller opens its comment form. */
  readonly onComment: (place: { readonly side: 'base' | 'head'; readonly line: number }) => void
}

/**
 * Where the reader was on a file's head side: its cursor's line, whether that line was on screen, how far below the lane's
 * top it sat (when on screen), and the lane's scroll.
 */
export interface KeptPlace {
  readonly line: number
  readonly visible: boolean
  readonly offset: number
  readonly scrollTop: number
}

export interface CodeHandle {
  /** Lays the highlighter's tones on every editor; the mount runs it in its own scope, so a redraw interrupts it. */
  readonly tone: Effect.Effect<void>
  readonly revealLine: (side: 'base' | 'head', line: number) => void
  readonly moveChunk: (delta: number) => void
  readonly openSearch: () => void
  readonly mark: (marks: ReadonlyArray<CodeMark>) => void
  /** Highlights the reader's place: its line and the word at its column (line 0 clears it). */
  readonly spot: (place: Place) => void
  /** Reads the head cursor's place before a redraw of the same file destroys this view, which starts its cursor at the top. */
  readonly keep: () => KeptPlace | null
  /** Puts a kept place back on the new drawing: the cursor, and the lane's scroll only where the reader had left it. */
  readonly restore: (kept: KeptPlace) => void
  readonly destroy: () => void
}

/** The tones the page's highlighter gave each line, laid on the editor as mark decorations once they arrive. */
const setTones = StateEffect.define<DecorationSet>()
const tones = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setTones)) return effect.value
    return value.map(transaction.changes)
  },
  provide: field => EditorView.decorations.from(field),
})

const toneMarks = new Map(Highlight.tones.map(tone => [tone, Decoration.mark({ class: toneClasses[tone] })]))

/** The decorations for a document's tokens from line `from` on; a line whose text no longer matches its tokens is left plain. */
const decorationsOf = (state: EditorState, lines: ReadonlyArray<ReadonlyArray<Token>>, from: number): DecorationSet => {
  const builder = new RangeSetBuilder<Decoration>()
  for (const [index, tokens] of lines.entries()) {
    if (from + index > state.doc.lines) break
    const line = state.doc.line(from + index)
    if (tokens.map(token => token.text).join('') !== line.text) continue
    let at = line.from
    for (const token of tokens) {
      const mark = token.tone === null ? undefined : toneMarks.get(token.tone)
      if (mark !== undefined && token.text.length > 0) builder.add(at, at + token.text.length, mark)
      at += token.text.length
    }
  }
  return builder.finish()
}

/** VS Code's folding without a grammar: a line folds over the lines below it that are indented deeper. */
const indentOf = (text: string) => (text.trim() === '' ? -1 : (/^\s*/u.exec(text)?.[0].length ?? 0))
const foldByIndent = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart)
  const own = indentOf(line.text)
  if (own < 0) return null
  let end = line.number
  for (let next = line.number + 1; next <= state.doc.lines; next++) {
    const indent = indentOf(state.doc.line(next).text)
    if (indent === -1) continue
    if (indent <= own) break
    end = next
  }
  return end === line.number ? null : { from: line.to, to: state.doc.line(end).to }
})

/** The page's tokens on CodeMirror: flat, quiet, the diff tints of the Review panel. */
const mix = (token: string, percent: number) => `color-mix(in srgb, var(--notre-color-${token}) ${percent}%, transparent)`
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--notre-color-fg)', backgroundColor: 'var(--notre-color-bg-code)', fontSize: 'inherit' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'var(--code-view-row-height, 1.55)' },
  '.cm-content': { caretColor: 'var(--notre-color-fg)' },
  '.cm-gutters': { backgroundColor: 'var(--notre-color-bg-code)', color: 'var(--notre-color-fg-subtle)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--notre-color-accent-subtle)' },
  // The ring shows for keyboard focus only: a click on the code focuses it too (so its keys arrive), without a frame.
  // It hangs on :focus-visible directly rather than on CodeMirror's asynchronous cm-focused class, so a keyboard ring
  // is drawn on the first frame the content holds the keys.
  '&.cm-focused': { outline: 'none' },
  '&:has(.cm-content:focus-visible)': { outline: '2px solid var(--notre-color-focus)', outlineOffset: '-2px' },
  // A changed line is tinted and carries its sign (GitHub's and VS Code's diff): + on the head, − on the base. Only the
  // words that changed get the stronger tint; a line added, deleted or rewritten whole keeps the line tint alone.
  '.cm-line': { position: 'relative', paddingInlineStart: '18px' },
  '.cm-changedLine, .cm-insertedLine': { backgroundColor: 'var(--notre-color-success-subtle)' },
  '&.cm-side-base .cm-changedLine': { backgroundColor: 'var(--notre-color-danger-subtle)' },
  '.cm-deletedLine, .cm-deletedChunk': { backgroundColor: 'var(--notre-color-danger-subtle)' },
  '.cm-deletedChunk': { paddingInlineStart: '0' },
  '.cm-deletedChunk .cm-deletedLine': { position: 'relative', paddingInlineStart: '18px' },
  '.cm-changedLine::before, .cm-deletedChunk .cm-deletedLine::before': {
    position: 'absolute',
    insetInlineStart: '5px',
    content: '"+"',
    color: 'var(--notre-color-success-ink)',
    userSelect: 'none',
  },
  '&.cm-side-base .cm-changedLine::before, .cm-deletedChunk .cm-deletedLine::before': { content: '"−"', color: 'var(--notre-color-danger-ink)' },
  '&.cm-side-head .cm-changedText, ins.cm-insertedLine .cm-changedText': { background: mix('success', 30), textDecoration: 'none' },
  '&.cm-side-base .cm-changedText, .cm-deletedChunk .cm-deletedText': { background: mix('danger', 30), textDecoration: 'none' },
  '& .cm-line.cm-wholeChange .cm-changedText, & .cm-deletedChunk.cm-wholeChange .cm-deletedText': { background: 'none' },
  // A file on one side only is one change: a quieter tint, so the reader's place still stands out on it.
  '&.cm-soleSide .cm-changedLine': { backgroundColor: mix('success', 7) },
  '&.cm-soleSide.cm-side-base .cm-changedLine': { backgroundColor: mix('danger', 7) },
  'ins.cm-insertedLine, del.cm-deletedLine, del': { textDecoration: 'none', backgroundColor: 'transparent' },
  '.cm-changeGutter': { width: '3px' },
  // The phone density (the viewer's phone head passes a row height): stronger diff tints, still readable in both
  // schemes; the merge gutter keeps its 2 px bar beside the tint.
  '&.cm-phoneDensity .cm-changedLine': { backgroundColor: mix('success', 20) },
  '&.cm-phoneDensity.cm-side-base .cm-changedLine': { backgroundColor: mix('danger', 20) },
  '&.cm-phoneDensity .cm-deletedChunk': { backgroundColor: 'transparent' },
  '&.cm-phoneDensity .cm-deletedChunk .cm-deletedLine': { backgroundColor: mix('danger', 20) },
  // A touched name keeps its own mark; its changed line keeps the red or green that says what happened to it.
  '&.cm-phoneDensity .cm-changedLine.cm-spotLine': { boxShadow: 'none' },
  '&.cm-phoneDensity.cm-soleSide .cm-changedLine': { backgroundColor: mix('success', 7) },
  '&.cm-phoneDensity.cm-soleSide.cm-side-base .cm-changedLine': { backgroundColor: mix('danger', 7) },
  '&.cm-phoneDensity.cm-side-head .cm-changedText, &.cm-phoneDensity.cm-side-head ins.cm-insertedLine .cm-changedText': {
    background: mix('success', 40),
    textDecoration: 'none',
  },
  '&.cm-phoneDensity.cm-side-base .cm-changedText, &.cm-phoneDensity .cm-deletedChunk .cm-deletedText': {
    background: mix('danger', 40),
    textDecoration: 'none',
  },
  '&.cm-phoneDensity .cm-line.cm-wholeChange .cm-changedText, &.cm-phoneDensity .cm-deletedChunk.cm-wholeChange .cm-deletedText': {
    background: 'none',
  },
  // A wrapping diff: a continuation hangs two characters past the line's own indent, else past the text's left edge; the sign
  // and the number stay on the first row, and the tint covers the whole block.
  '&.cm-wrapLines .cm-line': {
    paddingInlineStart: 'calc(18px + 2ch + var(--code-view-indent, 0ch))',
    textIndent: 'calc(-2ch - var(--code-view-indent, 0ch))',
  },
  '&.cm-wrapLines .cm-deletedChunk .cm-deletedLine': {
    paddingInlineStart: 'calc(18px + 2ch + var(--code-view-indent, 0ch))',
    textIndent: 'calc(-2ch - var(--code-view-indent, 0ch))',
  },
  // The sign inherits the line's negative indent, which would draw it past the pane's left edge.
  '&.cm-wrapLines .cm-changedLine::before, &.cm-wrapLines .cm-deletedChunk .cm-deletedLine::before': { top: '0', textIndent: '0' },
  '.cm-panels': { backgroundColor: 'var(--notre-color-bg-raised)', color: 'var(--notre-color-fg)', borderColor: 'var(--notre-color-border)' },
  '.cm-searchMatch': { backgroundColor: 'var(--notre-color-warning-subtle)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--notre-color-accent-subtle)' },
  '.cm-commentedLine': { boxShadow: 'inset 3px 0 0 var(--notre-color-accent)' },
  // The place the reader went to or clicked: its line and the word under the cursor, as VS Code's go-to highlights.
  '.cm-spotLine': { boxShadow: 'inset 0 0 0 9999px var(--notre-color-accent-subtle)' },
  '.cm-spotWord': { backgroundColor: mix('accent', 30), borderRadius: '2px' },
  // The bars are one line tall, so both sides of a split keep one row grid. The current hunk's header sticks to the
  // top while its lines scroll by, GitHub's sticky hunk header.
  '.cm-hunk': {
    position: 'sticky',
    top: '0',
    zIndex: '2',
    paddingInlineStart: '18px',
    backgroundColor: 'var(--code-view-hunk-bg, var(--notre-color-info-subtle))',
    color: 'var(--code-view-hunk-fg, var(--notre-color-info-ink))',
    whiteSpace: 'pre',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  '.cm-collapsedLines': {
    background: 'var(--notre-color-bg-muted)',
    color: 'var(--notre-color-fg-muted)',
    padding: '0 8px 0 18px',
    '&:before, &:after': { content: 'none' },
  },
  // A phone unfolds an unchanged run with a 44 px target, as every other control there.
  '@media (max-width: 767px)': {
    '.cm-collapsedLines': { display: 'flex', alignItems: 'center', minHeight: '44px' },
  },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--notre-color-bg-muted)', border: 'none', color: 'var(--notre-color-fg-muted)' },
  '.cm-diffLineNumbers .cm-gutterElement': { minWidth: '3ch', paddingInline: '3px 5px', textAlign: 'right' },
  '.cm-oldNumbers': { display: 'flex', flexDirection: 'column', color: 'var(--notre-color-danger-ink)' },
  // A line longer than the pane fades at the right edge while more of it is out of view.
  '&.cm-overflowRight::after': {
    content: '""',
    position: 'absolute',
    insetBlock: '0',
    insetInlineEnd: '0',
    width: 'var(--code-view-fade-width, 28px)',
    pointerEvents: 'none',
    background: 'linear-gradient(to right, transparent, var(--notre-color-bg-code))',
    zIndex: '3',
  },
})

/** The lines that carry a comment, as line decorations; replaced whole each time the caller's comments change. */
const setMarks = StateEffect.define<DecorationSet>()
const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects) if (effect.is(setMarks)) return effect.value
    return value.map(transaction.changes)
  },
  provide: field => EditorView.decorations.from(field),
})
const commentLine = Decoration.line({ class: 'cm-commentedLine', attributes: { 'data-code-comment-line': '' } })

/** Whether the editor's content really runs past its visible right edge: a subpixel rounding is not an overflow. */
export const overflowsRight = (scroll: { readonly clientWidth: number; readonly scrollWidth: number; readonly scrollLeft: number }) =>
  scroll.clientWidth > 0 && scroll.scrollWidth - scroll.scrollLeft - scroll.clientWidth > 1

/** The phone head's reading density: the row height it passes for code and diff rows, the 13 px text and the quiet chrome. */
const phoneDensity = (rowHeight: number): Extension =>
  EditorView.editorAttributes.of({
    class: 'cm-phoneDensity',
    style: `font-size: var(--notre-text-sm); --code-view-row-height: ${rowHeight}px; --code-view-hunk-bg: var(--notre-color-bg-code); --code-view-hunk-fg: var(--notre-color-fg-muted); --code-view-fade-width: 12px`,
  })

/** Spaces at a line's start when counting them is cheap (spaces only, no tab): a continuation starts under them. */
const wrapIndent = (text: string): number => {
  const spaces = /^ */u.exec(text)?.[0].length ?? 0
  if (spaces === 0 || spaces >= text.length || text.charAt(spaces) === '\t') return 0
  return spaces
}

const indentDecorations = new Map<number, Decoration>()
const indentLine = (indent: number): Decoration => {
  let decoration = indentDecorations.get(indent)
  if (decoration === undefined) {
    decoration = Decoration.line({ attributes: { style: `--code-view-indent:${indent}ch` } })
    indentDecorations.set(indent, decoration)
  }
  return decoration
}

/** In a wrapping diff, a line with a cheap indent wraps under it; any other starts its continuations at the text's left edge. */
const hangingIndent = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view)
    }
    build(view: EditorView): DecorationSet {
      const ranges: Array<Range<Decoration>> = []
      let through = 0
      for (const visible of view.visibleRanges) {
        const first = view.state.doc.lineAt(visible.from).number
        const last = view.state.doc.lineAt(visible.to).number
        for (let number = Math.max(first, through + 1); number <= last; number++) {
          const line = view.state.doc.line(number)
          const indent = wrapIndent(line.text)
          if (indent > 0) ranges.push(indentLine(indent).range(line.from))
        }
        through = Math.max(through, last)
      }
      return Decoration.set(ranges, true)
    }
  },
  { decorations: plugin => plugin.decorations },
)

/** A deleted chunk is a widget, not document lines: its lines get the same hanging indent, and its old-line numbers stay on their first row. */
const deletedWrap = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.measure(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.geometryChanged) this.measure(update.view)
    }
    measure(view: EditorView) {
      view.requestMeasure({
        read: view => {
          const chunks = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-deletedChunk')].filter(chunk => chunk.querySelector('.cm-deletedLine') !== null)
          const columns = [...view.dom.querySelectorAll<HTMLElement>('.cm-oldNumbers')]
          return chunks.map((chunk, index) => ({
            lines: [...chunk.querySelectorAll<HTMLElement>('.cm-deletedLine')].map(line => ({
              line,
              indent: wrapIndent(line.textContent ?? ''),
              height: line.getBoundingClientRect().height,
            })),
            numbers: [...(columns[index]?.children ?? [])].filter((row): row is HTMLElement => row instanceof HTMLElement),
          }))
        },
        write: measured => {
          for (const { lines, numbers } of measured)
            lines.forEach(({ line, indent, height }, index) => {
              if (indent > 0) line.style.setProperty('--code-view-indent', `${indent}ch`)
              else line.style.removeProperty('--code-view-indent')
              const row = numbers[index]
              if (row === undefined) return
              if (height > 0) row.style.height = `${height}px`
              else row.style.removeProperty('height')
            })
        },
      })
    }
  },
)

/** A wrapping diff: `EditorView.lineWrapping`, the hanging indent marks indented lines, deleted chunks follow. */
const wrapLines: Extension = [EditorView.lineWrapping, EditorView.editorAttributes.of({ class: 'cm-wrapLines' }), hangingIndent, deletedWrap]

/** Flags an editor whose longest line runs past its right edge, for the fade. */
const overflowFade = ViewPlugin.fromClass(
  class {
    readonly view: EditorView
    constructor(view: EditorView) {
      this.view = view
      this.check = this.check.bind(this)
      view.scrollDOM.addEventListener('scroll', this.check, { passive: true })
      this.check()
    }
    check() {
      this.view.requestMeasure({
        read: view => overflowsRight(view.scrollDOM),
        write: (over, view) => view.dom.classList.toggle('cm-overflowRight', over),
      })
    }
    update(update: ViewUpdate) {
      if (update.geometryChanged || update.viewportChanged) this.check()
    }
    destroy() {
      this.view.scrollDOM.removeEventListener('scroll', this.check)
    }
  },
)

/** The place the reader is at: its line and the word at its column. */
const setSpot = StateEffect.define<{ readonly line: number; readonly col: number }>()
const spotLine = Decoration.line({ class: 'cm-spotLine', attributes: { 'data-code-spot': '' } })
const spotWord = Decoration.mark({ class: 'cm-spotWord' })
const spots = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => {
    for (const effect of transaction.effects)
      if (effect.is(setSpot)) {
        const { line, col } = effect.value
        if (line < 1 || line > transaction.state.doc.lines) return Decoration.none
        const at = transaction.state.doc.line(line)
        const word = col > 0 ? transaction.state.wordAt(Math.min(at.from + col - 1, at.to)) : null
        return Decoration.set(word === null || word.empty ? [spotLine.range(at.from)] : [spotLine.range(at.from), spotWord.range(word.from, word.to)])
      }
    return value.map(transaction.changes)
  },
  provide: field => EditorView.decorations.from(field),
})

const common: Extension = [
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
  // Read-only content is not focusable by default: a click then leaves focus on the body and the
  // panel's keys (K, gd, gr) never arrive. A tab stop also lets keyboard users scroll the code.
  EditorView.contentAttributes.of({ tabindex: '0' }),
  codeFolding(),
  foldGutter(),
  foldByIndent,
  search({ top: true }),
  keymap.of([...searchKeymap, ...foldKeymap]),
  tones,
  marks,
  spots,
  overflowFade,
  theme,
  EditorState.phrases.of({ '$ unchanged lines': '↕ $ unchanged lines' }),
]
/** One editor's own numbers; the unified view draws its single numbers column instead (`unifiedNumbers`). */
const base: Extension = [lineNumbers(), common]

const marksOf = (state: EditorState, lines: ReadonlyArray<number>): DecorationSet => {
  const builder = new RangeSetBuilder<Decoration>()
  for (const line of [...new Set(lines)].filter(line => line >= 1 && line <= state.doc.lines).toSorted((a, b) => a - b))
    builder.add(state.doc.line(line).from, state.doc.line(line).from, commentLine)
  return builder.finish()
}

/** The 1-based lines on screen, for the highlighter's first slice. */
const visibleLines = (view: EditorView) => {
  const { from, to } = view.viewport
  return { from: view.state.doc.lineAt(from).number, to: view.state.doc.lineAt(to).number }
}

/** Lays the highlighter's tones on one editor as they arrive: the visible lines, then the whole file; over the cap it stays plain. */
const tone = (view: EditorView, path: string, highlightMax: number, alive: () => boolean) =>
  HighlightOffThread.batches({ code: view.state.doc.toString(), language: path, maxBytes: highlightMax, visible: visibleLines(view) }).pipe(
    Stream.runForEach(batch =>
      Effect.sync(() => {
        if (alive()) view.dispatch({ effects: setTones.of(decorationsOf(view.state, batch.lines, batch.from)) })
      }),
    ),
  )

/**
 * Reports a click as a place in a side, for the go-to keys and the hover card. `c` asks for a comment on the cursor's
 * line and stops there, so the panel around (which binds `c` to the last clicked place) does not answer it twice.
 */
const events = (side: 'base' | 'head', parent: HTMLElement, callbacks: CodeCallbacks) =>
  EditorView.domEventHandlers({
    mousedown: (event, view) => {
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos === null) return false
      const line = view.state.doc.lineAt(pos)
      // Where the clicked word starts, under its line, from the code area's corner: a card opens there.
      const word = view.state.wordAt(pos)
      const coords = view.coordsAtPos(word?.from ?? pos)
      const box = parent.getBoundingClientRect()
      const x = Math.round((coords?.left ?? event.clientX) - box.left)
      const y = Math.round((coords?.bottom ?? event.clientY) - box.top)
      const onWord = word !== null && !word.empty
      callbacks.onPlace({ side, line: line.number, col: pos - line.from + 1, x, y, word: onWord, jump: onWord && (event.metaKey || event.ctrlKey) })
      return false
    },
    keydown: (event, view) => {
      if (event.key !== 'c' || event.altKey || event.ctrlKey || event.metaKey) return false
      event.preventDefault()
      event.stopPropagation()
      callbacks.onComment({ side, line: view.state.doc.lineAt(view.state.selection.main.head).number })
      return true
    },
  })

/** Folding unchanged runs keeps three lines of context, as GitHub's and the old Review's expanders did. */
const collapsed = { margin: 3, minSize: 4 }

const textOf = (text: string) => Text.of(text.split(/\r\n?|\n/u))

/** A run of chunks close enough that their context touches: one `@@` header, as `git diff` groups them. */
interface Hunk {
  readonly fromA: number
  readonly countA: number
  readonly fromB: number
  readonly countB: number
}

/** The diff's hunks with three lines of context, in 1-based lines, `git diff`'s `@@ -a,n +b,m @@` numbers. */
const hunksOf = (chunks: ReadonlyArray<Chunk>, a: Text, b: Text): ReadonlyArray<Hunk> => {
  const margin = collapsed.margin
  const hunks: Array<{ startA: number; endA: number; startB: number; endB: number }> = []
  for (const chunk of chunks) {
    const startA = a.lineAt(chunk.fromA).number
    const startB = b.lineAt(chunk.fromB).number
    const endA = chunk.toA > chunk.fromA ? a.lineAt(Math.max(chunk.fromA, chunk.toA - 1)).number : startA - 1
    const endB = chunk.toB > chunk.fromB ? b.lineAt(Math.max(chunk.fromB, chunk.toB - 1)).number : startB - 1
    const context = {
      startA: Math.max(1, startA - margin),
      endA: Math.min(a.lines, endA + margin),
      startB: Math.max(1, startB - margin),
      endB: Math.min(b.lines, endB + margin),
    }
    const last = hunks.at(-1)
    // Context runs that touch or are shorter than what collapsing would hide read as one hunk.
    if (last !== undefined && context.startB - last.endB <= collapsed.minSize) {
      last.endA = context.endA
      last.endB = context.endB
    } else hunks.push(context)
  }
  return hunks.map(hunk => ({ fromA: hunk.startA, countA: hunk.endA - hunk.startA + 1, fromB: hunk.startB, countB: hunk.endB - hunk.startB + 1 }))
}

class HunkWidget extends WidgetType {
  readonly label: string
  readonly index: number
  readonly active: boolean
  constructor(label: string, index: number, active: boolean) {
    super()
    this.label = label
    this.index = index
    this.active = active
  }
  override eq(other: HunkWidget) {
    return other.label === this.label && other.index === this.index && other.active === this.active
  }
  toDOM() {
    const element = document.createElement('div')
    element.className = 'cm-hunk'
    element.setAttribute('data-code-hunk', '')
    // The hunk the cursor is in reads as data (`n` / `Shift+N` walk them), as the Review panel's hunks did.
    element.setAttribute('data-hunk', String(this.index))
    element.setAttribute('data-active', String(this.active))
    element.textContent = this.label
    return element
  }
}

/** The `@@` headers on one side; the one whose hunk holds the cursor is active (the first before the cursor reaches one). */
const hunkHeaders = (hunks: ReadonlyArray<Hunk>, side: 'base' | 'head'): Extension => {
  const starts = hunks.map(hunk => (side === 'base' ? hunk.fromA : hunk.fromB))
  const build = (state: EditorState): DecorationSet => {
    const cursor = state.doc.lineAt(state.selection.main.head).number
    const active = Math.max(
      0,
      starts.findLastIndex(start => start <= cursor),
    )
    return Decoration.set(
      hunks.map((hunk, index) => {
        const line = state.doc.line(Math.min(Math.max(starts[index] ?? 1, 1), state.doc.lines))
        const widget = new HunkWidget(`@@ -${hunk.fromA},${hunk.countA} +${hunk.fromB},${hunk.countB} @@`, index, index === active)
        return Decoration.widget({ widget, block: true, side: -2 }).range(line.from)
      }),
      true,
    )
  }
  return StateField.define<DecorationSet>({
    create: build,
    update: (value, transaction) => (transaction.selection === undefined && !transaction.docChanged ? value : build(transaction.state)),
    provide: field => EditorView.decorations.from(field),
  })
}

/** Whether a chunk adds or deletes whole lines only: its words then get no tint over the line's. */
const whole = (chunk: Chunk) => chunk.fromA === chunk.toA || chunk.fromB === chunk.toB
const wholeLine = Decoration.line({ class: 'cm-wholeChange' })
const addedLine = Decoration.line({ class: 'cm-changedLine cm-wholeChange' })

/** Past this share of a line's own text changed, the line reads as rewritten: word tints would paint all of it. */
const rewritten = 0.6

/** Whether most of `line`'s text (its indent aside) lies in the chunk's changed spans on `side`. */
const mostlyChanged = (chunk: Chunk, side: 'base' | 'head', line: { readonly from: number; readonly to: number; readonly text: string }) => {
  const indent = line.text.length - line.text.trimStart().length
  const from = line.from + indent
  const size = line.to - from
  if (size <= 0) return true
  const offset = side === 'base' ? chunk.fromA : chunk.fromB
  let changed = 0
  for (const change of chunk.changes) {
    const [start, end] = side === 'base' ? [change.fromA + offset, change.toA + offset] : [change.fromB + offset, change.toB + offset]
    changed += Math.max(0, Math.min(end, line.to) - Math.max(start, from))
  }
  return changed / size >= rewritten
}

/**
 * The diff's own marks on one side: an `@@` header above each hunk, and `cm-wholeChange` on lines a chunk adds,
 * deletes or rewrites whole (GitHub tints words only on lines that kept most of their text). `chunks` are computed
 * here with merge's own diff, so they match the tints `@codemirror/merge` draws.
 */
const diffMarks = (chunks: ReadonlyArray<Chunk>, hunks: ReadonlyArray<Hunk>, side: 'base' | 'head', doc: Text): Extension => {
  const ranges: Array<Range<Decoration>> = []
  for (const chunk of chunks) {
    const [from, to] = side === 'base' ? [chunk.fromA, chunk.toA] : [chunk.fromB, chunk.toB]
    for (let at = from; at < to && at <= doc.length;) {
      const line = doc.lineAt(at)
      if (whole(chunk) || mostlyChanged(chunk, side, line)) ranges.push(wholeLine.range(line.from))
      at = line.to + 1
    }
  }
  return [hunkHeaders(hunks, side), EditorView.decorations.of(Decoration.set(ranges, true))]
}

/** A file on one side only (added or deleted): every line is a change, tinted and signed. */
const allChanged = (doc: Text): Extension => {
  const ranges: Array<Range<Decoration>> = []
  for (let line = 1; line <= doc.lines; line++) ranges.push(addedLine.range(doc.line(line).from))
  return EditorView.decorations.of(Decoration.set(ranges))
}

/** The base lines a chunk holds, as `Text` lines. */
const baseLines = (chunk: Chunk, a: Text) => {
  if (chunk.toA <= chunk.fromA) return []
  const first = a.lineAt(chunk.fromA).number
  const last = a.lineAt(Math.max(chunk.fromA, chunk.toA - 1)).number
  return Array.from({ length: last - first + 1 }, (_, index) => a.line(first + index))
}

/** Unified: merge draws a deletion as a block; one that deletes or rewrites whole lines gets `cm-wholeChange` too. */
const wholeDeletions = (chunks: ReadonlyArray<Chunk>, a: Text) => {
  const starts = new Set(
    chunks.filter(chunk => whole(chunk) || baseLines(chunk, a).every(line => mostlyChanged(chunk, 'base', line))).map(chunk => chunk.fromB),
  )
  return ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        this.mark(view)
      }
      update(update: ViewUpdate) {
        if (update.viewportChanged || update.docChanged || update.geometryChanged) this.mark(update.view)
      }
      mark(view: EditorView) {
        view.requestMeasure({
          read: () => [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-deletedChunk')].map(element => ({ element, pos: view.posAtDOM(element) })),
          write: found => {
            for (const { element, pos } of found) element.classList.toggle('cm-wholeChange', starts.has(pos))
          },
        })
      }
    },
  )
}

class HeadNumber extends GutterMarker {
  readonly number: number
  constructor(number: number) {
    super()
    this.number = number
  }
  override eq(other: HeadNumber) {
    return other.number === this.number
  }
  override toDOM() {
    return document.createTextNode(String(this.number))
  }
}

class NumbersMarker extends GutterMarker {
  readonly numbers: ReadonlyArray<number | null>
  constructor(numbers: ReadonlyArray<number | null>) {
    super()
    this.numbers = numbers
  }
  override eq(other: NumbersMarker) {
    return other.numbers.join() === this.numbers.join()
  }
  override toDOM() {
    const element = document.createElement('div')
    element.className = 'cm-oldNumbers'
    for (const number of this.numbers) {
      const row = element.appendChild(document.createElement('div'))
      row.textContent = number === null ? '' : String(number)
    }
    return element
  }
}

/**
 * Unified: one numbers column, as GitHub's phone diff reads. A head line shows its head number; a deletion block lists
 * the base lines it holds, one per row, in the deletion's colour. Two columns cost a phone about 90 px of code.
 */
const unifiedNumbers = (chunks: ReadonlyArray<Chunk>, a: Text, b: Text): Extension => {
  const deleted = new Map(
    chunks.filter(chunk => chunk.toA > chunk.fromA).map(chunk => [chunk.fromB, new NumbersMarker(baseLines(chunk, a).map(line => line.number))] as const),
  )
  return gutter({
    class: 'cm-diffLineNumbers',
    lineMarker: (view, line) => new HeadNumber(view.state.doc.lineAt(line.from).number),
    widgetMarker: (_view, widget, block) => (widget instanceof HunkWidget ? null : (deleted.get(block.from) ?? null)),
    initialSpacer: () => new HeadNumber(Math.max(a.lines, b.lines)),
  })
}

/** The lane a reveal scrolls in: the nearest ancestor that scrolls vertically (the Review panel's lane, the viewer's pane). */
const laneOf = (parent: HTMLElement): HTMLElement | null => {
  for (let node = parent.parentElement; node !== null; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return node
  }
  return null
}

/**
 * Where the lane's visible part starts for a line inside `editor`: below its top edge and below every sticky element
 * that precedes the editor on its way up to the lane (the Review panel's summary bar and the file's own head), measured
 * where each one is drawn now.
 */
const uncoveredTop = (lane: HTMLElement, editor: HTMLElement) => {
  let top = lane.getBoundingClientRect().top
  for (let branch: HTMLElement | null = editor; branch !== null && branch !== lane; branch = branch.parentElement) {
    for (let sibling = branch.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
      if (getComputedStyle(sibling).position === 'sticky') top = Math.max(top, sibling.getBoundingClientRect().bottom)
    }
  }
  return top
}

/**
 * After a hunk step, shows the hunk from its `@@` header down, below whatever sticks over the lane's top. The editor's own
 * scroll brings the changed line in but knows neither the header widget above it nor the sticky heads, so `Shift+N` left
 * the header it walked back to hidden. This runs before that scroll in the same frame; a hunk the editor had not drawn
 * yet is measured again on the next frame, once that scroll drew it.
 */
const revealHunk = (view: EditorView, lane: HTMLElement, attempt: number): void =>
  view.requestMeasure({
    key: 'code-view-hunk-reveal',
    read: () => {
      const header = view.dom.querySelector<HTMLElement>('[data-code-hunk][data-active="true"]')
      const cursor = view.coordsAtPos(view.state.selection.main.head)
      if (header === null || cursor === null) return undefined
      const top = uncoveredTop(lane, view.dom)
      const from = header.getBoundingClientRect().top
      // Seen whole already: nothing moves. Otherwise the header goes to the top of what the reader sees.
      return from >= top && cursor.bottom <= lane.getBoundingClientRect().bottom ? 0 : from - top
    },
    write: move => {
      if (move === undefined) {
        if (attempt < 2) view.win.requestAnimationFrame(() => revealHunk(view, lane, attempt + 1))
        return
      }
      if (move !== 0) lane.scrollTop += move
    },
  })

/**
 * Draws `doc` into `parent`: a split merge view, a unified one (the head with the base's deleted lines between), or one
 * editor when a side is missing. `callbacks` hear every click and every `c`.
 */
export const mountCode = (parent: HTMLElement, doc: CodeDoc, callbacks: CodeCallbacks): CodeHandle => {
  const editors: Array<{ readonly side: 'base' | 'head'; readonly view: EditorView }> = []
  let alive = true
  let merge: MergeView | null = null
  const collapseUnchanged = doc.collapse ? collapsed : undefined
  const sideClass = (side: 'base' | 'head') => EditorView.editorAttributes.of({ class: `cm-side-${side}` })
  const soleSide = EditorView.editorAttributes.of({ class: 'cm-soleSide' })
  const density: ReadonlyArray<Extension> = [
    ...(doc.rowHeight === undefined ? [] : [phoneDensity(doc.rowHeight)]),
    ...(doc.wrap === true || (doc.rowHeight !== undefined && doc.plain !== true) ? [wrapLines] : []),
  ]
  if (doc.base !== null && doc.head !== null) {
    const a = textOf(doc.base)
    const b = textOf(doc.head)
    const chunks = Chunk.build(a, b, { scanLimit: 500 })
    const hunks = hunksOf(chunks, a, b)
    if (doc.layout === 'split') {
      merge = new MergeView({
        a: { doc: a, extensions: [base, sideClass('base'), diffMarks(chunks, hunks, 'base', a), events('base', parent, callbacks), ...density] },
        b: { doc: b, extensions: [base, sideClass('head'), diffMarks(chunks, hunks, 'head', b), events('head', parent, callbacks), ...density] },
        parent,
        highlightChanges: true,
        gutter: true,
        ...(collapseUnchanged === undefined ? {} : { collapseUnchanged }),
      })
      editors.push({ side: 'base', view: merge.a }, { side: 'head', view: merge.b })
    } else {
      const unified = unifiedMergeView({
        original: a,
        mergeControls: false,
        highlightChanges: true,
        gutter: true,
        syntaxHighlightDeletions: false,
        ...(collapseUnchanged === undefined ? {} : { collapseUnchanged }),
      })
      const extensions = [
        unifiedNumbers(chunks, a, b),
        common,
        sideClass('head'),
        unified,
        diffMarks(chunks, hunks, 'head', b),
        wholeDeletions(chunks, a),
        events('head', parent, callbacks),
        ...density,
      ]
      editors.push({ side: 'head', view: new EditorView({ parent, state: EditorState.create({ doc: b, extensions }) }) })
    }
  } else {
    const side = doc.head === null ? 'base' : 'head'
    const text = textOf(doc.head ?? doc.base ?? '')
    // An added or deleted file is one change: tinted and signed whole, as a diff of an empty side reads.
    const changed = doc.base === null && doc.head === null ? [] : allChanged(text)
    editors.push({
      side,
      view: new EditorView({
        parent,
        state: EditorState.create({ doc: text, extensions: [base, sideClass(side), soleSide, changed, events(side, parent, callbacks), ...density] }),
      }),
    })
  }

  const editorOf = (side: 'base' | 'head') => editors.find(editor => editor.side === side) ?? editors[0]
  // Opens the folded run a line sits in, as clicking its bar does, and returns the line; it moves no cursor and no scroll.
  const openLine = (side: 'base' | 'head', line: number) => {
    const editor = editorOf(side)
    if (editor === undefined) return null
    const view = editor.view
    const at = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines))
    const block = view.lineBlockAt(at.from)
    if (block.from < at.from || block.to > at.to) {
      view.dispatch({ effects: uncollapseUnchanged.of(block.from) })
      const sibling = mergeViewSiblings(view)
      const other = sibling === null ? null : sibling.a === view ? sibling.b : sibling.a
      if (other !== null) {
        const otherBlock = other.lineBlockAt(other.state.doc.line(Math.min(at.number, other.state.doc.lines)).from)
        other.dispatch({ effects: uncollapseUnchanged.of(otherBlock.from) })
      }
    }
    return { view, at }
  }
  const revealLine = (side: 'base' | 'head', line: number) => {
    const opened = openLine(side, line)
    if (opened === null) return
    opened.view.dispatch({ selection: EditorSelection.cursor(opened.at.from), effects: EditorView.scrollIntoView(opened.at.from, { y: 'center' }) })
  }
  return {
    tone: Effect.forEach(editors, editor => tone(editor.view, doc.path, doc.highlightMax, () => alive), { discard: true, concurrency: 'unbounded' }),
    revealLine,
    keep: () => {
      const editor = editorOf('head')
      if (editor === undefined) return null
      const view = editor.view
      const head = view.state.selection.main.head
      // A cursor that never moved is where a new drawing starts anyway: nothing to keep.
      if (head === 0) return null
      const lane = laneOf(parent)
      const box = lane?.getBoundingClientRect() ?? { top: 0, bottom: globalThis.innerHeight }
      const line = view.state.doc.lineAt(head)
      const coords = view.coordsAtPos(line.from)
      return {
        line: line.number,
        visible: coords !== null && coords.top >= box.top && coords.bottom <= box.bottom,
        offset: coords === null ? 0 : coords.top - box.top,
        scrollTop: lane?.scrollTop ?? 0,
      }
    },
    restore: kept => {
      const opened = openLine('head', kept.line)
      if (opened === null) return
      const { view, at } = opened
      view.dispatch({ selection: EditorSelection.cursor(at.from) })
      const lane = laneOf(parent)
      if (kept.visible) {
        // The line keeps its distance from the lane's top, as the reader left it: no centring, the lane moves by the difference.
        const coords = view.coordsAtPos(at.from)
        if (lane !== null && coords !== null) lane.scrollTop += coords.top - (lane.getBoundingClientRect().top + kept.offset)
        return
      }
      // The cursor only: a reader who had scrolled away from it keeps the lane where it was, not the cursor's line.
      if (lane !== null && lane.scrollTop !== kept.scrollTop) lane.scrollTop = kept.scrollTop
    },
    spot: place => {
      for (const editor of editors) {
        const own = editors.length === 1 || editor.side === place.side
        editor.view.dispatch({ effects: setSpot.of(own ? { line: place.line, col: place.col } : { line: 0, col: 0 }) })
      }
    },
    moveChunk: delta => {
      const editor = editorOf('head')
      if (editor === undefined) return
      const view = editor.view
      // Before the first change the first hunk already reads as current (its header is active), so `n` goes to the
      // second one, as it did when the Review panel walked its own hunks.
      const found = getChunks(view.state)
      const first = found?.chunks[0]
      if (delta > 0 && found !== null && first !== undefined) {
        const start = found.side === 'a' ? first.fromA : first.fromB
        if (view.state.selection.main.head < start) view.dispatch({ selection: EditorSelection.cursor(start) })
      }
      const command = delta > 0 ? goToNextChunk : goToPreviousChunk
      command({ state: view.state, dispatch: transaction => view.dispatch(transaction) })
      const lane = laneOf(parent)
      if (lane !== null) revealHunk(view, lane, 0)
    },
    openSearch: () => {
      const editor = editorOf('head')
      if (editor !== undefined) openSearchPanel(editor.view)
    },
    mark: wanted => {
      for (const editor of editors) {
        // A one-editor view of a missing side shows the other side's lines, so its marks are all of them.
        const lines = wanted.filter(mark => editors.length === 1 || mark.side === editor.side).map(mark => mark.line)
        editor.view.dispatch({ effects: setMarks.of(marksOf(editor.view.state, lines)) })
      }
    },
    destroy: () => {
      alive = false
      if (merge !== null) merge.destroy()
      else for (const editor of editors) editor.view.destroy()
    },
  }
}
