import type { KeyPress } from '../input/keys.ts'
import { Text } from '../render/text.ts'
import { FieldEditor } from './field.ts'
import type { Field } from './model.ts'

/**
 * Vim editing for the TUI composer: normal, insert and replace modes with the motions, operators, text objects and
 * registers Codex's composer supports. Ported from Codex `bottom_pane/textarea/vim*.rs` and `vim_commands.rs`
 * (openai/codex, Apache-2.0, NOTICE in `.tmp/notrecodex/2026-12-30/codex`), simplified to plain text without rich
 * paste elements: every piece of state lives in `VimState`, which the TUI model holds as data (golden rule 12), so a
 * key press, a test and a paired agent all drive the same pure update.
 */

type VimMode = 'normal' | 'insert' | 'replace'
type VimOperatorName = 'delete' | 'yank' | 'change'
type VimScope = 'inner' | 'around'
type VimMotionName = 'left' | 'right' | 'up' | 'down' | 'word-forward' | 'word-backward' | 'word-end' | 'line-start' | 'line-end' | 'jump-top' | 'jump-bottom'
type VimFindMotion = 'forward' | 'backward' | 'till-forward' | 'till-backward'
type VimTextObjectName = 'word' | 'big-word' | 'paren' | 'bracket' | 'brace' | 'double-quote' | 'single-quote' | 'backtick'
type VimDirection = 'forward' | 'backward'

type VimTarget =
  | { readonly _tag: 'Character' }
  | { readonly _tag: 'Line' }
  | { readonly _tag: 'LineEnd' }
  | { readonly _tag: 'Motion'; readonly motion: VimMotionName }
  | { readonly _tag: 'TextObject'; readonly scope: VimScope; readonly object: VimTextObjectName }
  | { readonly _tag: 'Find'; readonly motion: VimFindMotion; readonly char: string }
  | { readonly _tag: 'Search'; readonly query: string; readonly direction: VimDirection }
  | { readonly _tag: 'Jump'; readonly last: boolean }

type VimInsertPosition = 'cursor' | 'after' | 'line-start' | 'line-end' | 'open-above' | 'open-below'

type VimAction =
  | { readonly _tag: 'Insert'; readonly position: VimInsertPosition }
  | { readonly _tag: 'EnterReplace' }
  | { readonly _tag: 'Delete'; readonly target: VimTarget }
  | { readonly _tag: 'Change'; readonly target: VimTarget }
  | { readonly _tag: 'Replace'; readonly char: string }
  | { readonly _tag: 'ToggleCase' }
  | { readonly _tag: 'Paste'; readonly before: boolean }
  | { readonly _tag: 'RestoreReplaced' }

type VimRecorded =
  | { readonly _tag: 'Action'; readonly action: VimAction; readonly count: number }
  | { readonly _tag: 'Text'; readonly text: string }
  | { readonly _tag: 'Key'; readonly keyId: string; readonly keyText: string }

type VimPending =
  | { readonly _tag: 'Operator'; readonly operator: VimOperatorName }
  | { readonly _tag: 'TextObject'; readonly operator: VimOperatorName; readonly scope: VimScope }
  | { readonly _tag: 'Replace' }
  | { readonly _tag: 'Find'; readonly motion: VimFindMotion; readonly operator: VimOperatorName | null }
  | { readonly _tag: 'JumpPrefix'; readonly operator: VimOperatorName | null }

interface VimSearchInput {
  readonly direction: VimDirection
  readonly text: string
}

interface VimSearchState {
  readonly query: string
  readonly direction: VimDirection
  readonly input: VimSearchInput | null
}

interface VimSnapshot {
  readonly text: string
  readonly caret: number
}

interface VimReplaceStep {
  readonly start: number
  readonly inserted: number
  readonly original: string
  readonly cursorBefore: number
}

export interface VimState {
  readonly enabled: boolean
  readonly mode: VimMode
  readonly pending: VimPending | null
  readonly count: number
  readonly operatorCount: number
  readonly register: { readonly text: string; readonly linewise: boolean }
  readonly lastChange: ReadonlyArray<VimRecorded>
  readonly pendingChange: ReadonlyArray<VimRecorded>
  readonly changed: boolean
  readonly undo: ReadonlyArray<VimSnapshot>
  readonly redo: ReadonlyArray<VimSnapshot>
  readonly search: VimSearchState
  readonly replaceStack: ReadonlyArray<VimReplaceStep>
  readonly pendingUndo: VimSnapshot | null
}

interface VimResult {
  readonly composer: Field
  readonly vim: VimState
  readonly handled: boolean
}

const noPending = { _tag: 'None' } as const
type NoPending = typeof noPending
type Pending = VimPending | NoPending

interface WorkingVim {
  enabled: boolean
  mode: VimMode
  pending: Pending
  count: number
  operatorCount: number
  register: { text: string; linewise: boolean }
  lastChange: ReadonlyArray<VimRecorded>
  pendingChange: ReadonlyArray<VimRecorded>
  changed: boolean
  undo: ReadonlyArray<VimSnapshot>
  redo: ReadonlyArray<VimSnapshot>
  search: { query: string; direction: VimDirection; input: VimSearchInput | null }
  replaceStack: ReadonlyArray<VimReplaceStep>
  pendingUndo: VimSnapshot | null
}

interface Session {
  text: string
  caret: number
  vim: WorkingVim
  replaying: boolean
}

export const initialVim = (enabled: boolean): VimState => ({
  enabled,
  mode: enabled ? 'normal' : 'insert',
  pending: null,
  count: 0,
  operatorCount: 0,
  register: { text: '', linewise: false },
  lastChange: [],
  pendingChange: [],
  changed: false,
  undo: [],
  redo: [],
  search: { query: '', direction: 'forward', input: null },
  replaceStack: [],
  pendingUndo: null,
})

const draftOf = (state: VimState): WorkingVim => ({
  ...state,
  pending: state.pending ?? noPending,
  register: { ...state.register },
  lastChange: [...state.lastChange],
  pendingChange: [...state.pendingChange],
  undo: [...state.undo],
  redo: [...state.redo],
  search: { ...state.search, input: state.search.input === null ? null : { ...state.search.input } },
  replaceStack: [...state.replaceStack],
  pendingUndo: state.pendingUndo === null ? null : { ...state.pendingUndo },
})

const stateOf = (vim: WorkingVim): VimState => ({
  ...vim,
  pending: vim.pending._tag === 'None' ? null : vim.pending,
  register: { ...vim.register },
  lastChange: [...vim.lastChange],
  pendingChange: [...vim.pendingChange],
  undo: [...vim.undo],
  redo: [...vim.redo],
  search: { ...vim.search, input: vim.search.input === null ? null : { ...vim.search.input } },
  replaceStack: [...vim.replaceStack],
  pendingUndo: vim.pendingUndo === null ? null : { ...vim.pendingUndo },
})

const withEnabled = (state: VimState, enabled: boolean): VimState => ({
  ...initialVim(enabled),
  // The kill register and undo history survive toggling, as Codex keeps its kill buffer and edit history.
  register: { ...state.register },
  undo: [...state.undo],
  redo: [...state.redo],
  enabled,
  mode: enabled ? 'normal' : 'insert',
})

const afterSubmit = (state: VimState): VimState => ({
  ...initialVim(state.enabled),
  mode: 'insert',
  register: { ...state.register },
})

const clearPending = (state: VimState): VimState => ({
  ...state,
  pending: null,
  count: 0,
  operatorCount: 0,
  search: { ...state.search, input: null },
  replaceStack: [],
  pendingChange: [],
  changed: false,
  pendingUndo: null,
})

/** `External edit` (a semantic edit or external editor): the old pending command no longer applies. */
const afterExternalEdit = (state: VimState): VimState => clearPending(state)

// ---------------------------------------------------------------------------
// Text helpers: grapheme boundaries, lines, words and text objects.
// ---------------------------------------------------------------------------

interface Grapheme {
  readonly text: string
  readonly start: number
  readonly end: number
}

const graphemesOf = (text: string): ReadonlyArray<Grapheme> => {
  const out: Array<Grapheme> = []
  let at = 0
  for (const grapheme of Text.graphemes(text)) {
    const end = at + grapheme.length
    out.push({ text: grapheme, start: at, end })
    at = end
  }
  return out
}

interface TextRange {
  readonly from: number
  readonly to: number
}

const boundariesOf = (text: string): ReadonlyArray<number> => [0, ...graphemesOf(text).map(grapheme => grapheme.end)]

const previousBoundary = (text: string, caret: number): number => boundariesOf(text).findLast(point => point < caret) ?? 0
const nextBoundary = (text: string, caret: number): number => boundariesOf(text).find(point => point > caret) ?? text.length
const snapBoundary = (text: string, caret: number): number => {
  const clamped = Math.min(Math.max(0, caret), text.length)
  if (boundariesOf(text).includes(clamped)) return clamped
  return boundariesOf(text).findLast(point => point <= clamped) ?? 0
}

const lineStart = (text: string, pos: number): number => {
  const clamped = Math.min(Math.max(0, pos), text.length)
  if (clamped === 0) return 0
  return text.lastIndexOf('\n', clamped - 1) + 1
}

const lineEnd = (text: string, pos: number): number => {
  const clamped = Math.min(Math.max(0, pos), text.length)
  const found = text.indexOf('\n', clamped)
  return found === -1 ? text.length : found
}

const firstNonBlank = (text: string, pos: number): number => {
  const bol = lineStart(text, pos)
  const eol = lineEnd(text, bol)
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.start < bol) continue
    if (grapheme.start >= eol) break
    if (!/^\s$/u.test(grapheme.text)) return grapheme.start
  }
  return eol
}

const currentLineEndCursor = (text: string, caret: number): number => {
  const bol = lineStart(text, caret)
  const eol = lineEnd(text, caret)
  return eol > bol ? Math.max(bol, previousBoundary(text, eol)) : eol
}

const lineRangeWithNewline = (text: string, caret: number): TextRange => {
  const bol = lineStart(text, caret)
  const eol = lineEnd(text, bol)
  return { from: bol, to: eol < text.length ? eol + 1 : eol }
}

const countedLinesRange = (text: string, caret: number, count: number): TextRange => {
  const start = lineStart(text, caret)
  let end = start
  const limit = Math.max(1, Math.min(999, count))
  for (let index = 0; index < limit; index++) {
    const eol = lineEnd(text, end)
    end = eol + (eol < text.length ? 1 : 0)
    if (end === text.length) break
  }
  return { from: start, to: end }
}

const countNewlines = (text: string): number => {
  let count = 0
  for (const char of text) if (char === '\n') count++
  return count
}

const WORD_SEPARATORS = '`~!@#$%^&*()-=+[{]}\\|;:\'",.<>/?'
const isWordSeparator = (char: string) => WORD_SEPARATORS.includes(char)

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

interface WordPiece {
  readonly start: number
  readonly end: number
}

const wordPieces = (run: string): ReadonlyArray<WordPiece> => {
  const pieces: Array<WordPiece> = []
  for (const segment of wordSegmenter.segment(run)) {
    const text = segment.segment
    const base = segment.index
    if (text === '') continue
    const graphemes = Text.graphemes(text)
    let pieceStart = 0
    let offset = 0
    let inSeparator = false
    let first = true
    for (const grapheme of graphemes) {
      const separator = isWordSeparator(grapheme[0] ?? '')
      if (first) {
        inSeparator = separator
        first = false
      } else if (separator !== inSeparator) {
        pieces.push({ start: base + pieceStart, end: base + offset })
        pieceStart = offset
        inSeparator = separator
      }
      offset += grapheme.length
    }
    if (!first) pieces.push({ start: base + pieceStart, end: base + offset })
  }
  return pieces
}

const allSeparators = (text: string): boolean => {
  if (text === '') return false
  for (const char of text) if (!isWordSeparator(char)) return false
  return true
}

interface NonWhitespaceRun {
  readonly start: number
  readonly end: number
}

const nonWhitespaceRuns = (text: string): ReadonlyArray<NonWhitespaceRun> => {
  const runs: Array<NonWhitespaceRun> = []
  let start: number | null = null
  for (const grapheme of graphemesOf(text)) {
    if (/^\s$/u.test(grapheme.text)) {
      if (start !== null) {
        runs.push({ start, end: grapheme.start })
        start = null
      }
    } else if (start === null) {
      start = grapheme.start
    }
  }
  if (start !== null) runs.push({ start, end: text.length })
  return runs
}

const followingWhitespaceEnd = (text: string, start: number): number => {
  let end = start
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.start < start) continue
    if (!/^\s$/u.test(grapheme.text)) break
    end = grapheme.end
  }
  return end
}

const precedingWhitespaceStart = (text: string, end: number): number => {
  let start = end
  const reversed = [...graphemesOf(text)].reverse()
  for (const grapheme of reversed) {
    if (grapheme.end > end) continue
    if (!/^\s$/u.test(grapheme.text)) break
    start = grapheme.start
  }
  return start
}

const expandWordAround = (text: string, inner: NonWhitespaceRun): NonWhitespaceRun => {
  const following = followingWhitespaceEnd(text, inner.end)
  if (following > inner.end) return { start: inner.start, end: following }
  return { start: precedingWhitespaceStart(text, inner.start), end: inner.end }
}

const wordObjectRange = (text: string, caret: number, scope: VimScope, bigWord: boolean): NonWhitespaceRun | undefined => {
  const runs = nonWhitespaceRuns(text)
  const run = runs.find(each => (each.start <= caret && caret < each.end) || (each.start < each.end && caret === each.end))
  if (run === undefined) return undefined
  let inner: NonWhitespaceRun = run
  if (!bigWord) {
    const pieces = wordPieces(text.slice(run.start, run.end)).map(piece => ({ start: run.start + piece.start, end: run.start + piece.end }))
    let last: NonWhitespaceRun | undefined
    let found: NonWhitespaceRun | undefined
    for (const piece of pieces) {
      last = piece
      if (piece.start <= caret && caret < piece.end) {
        found = piece
        break
      }
    }
    inner = found ?? (caret === run.end ? last : undefined) ?? run
  }
  return scope === 'inner' ? inner : expandWordAround(text, inner)
}

const isEscaped = (text: string, pos: number): boolean => {
  let backslashes = 0
  for (let index = pos - 1; index >= 0 && text[index] === '\\'; index--) backslashes++
  return backslashes % 2 === 1
}

const pairedTextObjectRange = (text: string, caret: number, scope: VimScope, open: string, close: string): { from: number; to: number } | undefined => {
  const stack: Array<number> = []
  let best: { from: number; to: number } | undefined
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.text === open) stack.push(grapheme.start)
    else if (grapheme.text === close) {
      const openIndex = stack.pop()
      if (openIndex === undefined) continue
      if (openIndex <= caret && caret <= grapheme.start) {
        const candidate = scope === 'inner' ? { from: openIndex + open.length, to: grapheme.start } : { from: openIndex, to: grapheme.end }
        if (candidate.from <= candidate.to && (best === undefined || candidate.to - candidate.from < best.to - best.from)) best = candidate
      }
    }
  }
  return best
}

const quotedTextObjectRange = (text: string, caret: number, scope: VimScope, quote: string): { from: number; to: number } | undefined => {
  const bol = lineStart(text, caret)
  const eol = lineEnd(text, caret)
  let open: number | null = null
  let best: { from: number; to: number } | undefined
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.start < bol) continue
    if (grapheme.start >= eol) break
    if (grapheme.text !== quote || isEscaped(text, grapheme.start)) continue
    if (open !== null) {
      if (open <= caret && caret <= grapheme.start) {
        const candidate = scope === 'inner' ? { from: open + quote.length, to: grapheme.start } : { from: open, to: grapheme.end }
        if (candidate.from <= candidate.to && (best === undefined || candidate.to - candidate.from < best.to - best.from)) best = candidate
      }
      open = null
    } else open = grapheme.start
  }
  return best
}

const textObjectRange = (text: string, caret: number, scope: VimScope, object: VimTextObjectName): { from: number; to: number } | undefined => {
  switch (object) {
    case 'word':
    case 'big-word': {
      const range = wordObjectRange(text, caret, scope, object === 'big-word')
      return range === undefined ? undefined : { from: range.start, to: range.end }
    }
    case 'paren':
      return pairedTextObjectRange(text, caret, scope, '(', ')')
    case 'bracket':
      return pairedTextObjectRange(text, caret, scope, '[', ']')
    case 'brace':
      return pairedTextObjectRange(text, caret, scope, '{', '}')
    case 'double-quote':
      return quotedTextObjectRange(text, caret, scope, '"')
    case 'single-quote':
      return quotedTextObjectRange(text, caret, scope, "'")
    case 'backtick':
      return quotedTextObjectRange(text, caret, scope, '`')
  }
}

// ---------------------------------------------------------------------------
// Word motions, vertical motion and character find.
// ---------------------------------------------------------------------------

const firstNonWhitespaceFrom = (text: string, pos: number): number | undefined => {
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.start < pos) continue
    if (!/^\s$/u.test(grapheme.text)) return grapheme.start
  }
  return undefined
}

const endOfNextWordFrom = (text: string, cursor: number): number => {
  const first = firstNonWhitespaceFrom(text, cursor)
  if (first === undefined) return text.length
  let runEnd = text.length
  for (const grapheme of graphemesOf(text)) {
    if (grapheme.start < first) continue
    if (/^\s$/u.test(grapheme.text)) {
      runEnd = grapheme.start
      break
    }
  }
  const run = text.slice(first, runEnd)
  const pieces = wordPieces(run)
  const firstPiece = pieces[0]
  if (firstPiece === undefined) return first
  let end = first + firstPiece.end
  if (allSeparators(run.slice(firstPiece.start, firstPiece.end))) {
    for (let index = 1; index < pieces.length; index++) {
      const piece = pieces[index]
      if (piece === undefined || !allSeparators(run.slice(piece.start, piece.end))) break
      end = first + piece.end
    }
  }
  return end
}

const vimWordEndExclusive = (text: string, caret: number): number => {
  const end = endOfNextWordFrom(text, caret)
  const target = end > caret ? previousBoundary(text, end) : end
  if (target === caret && end < text.length) return endOfNextWordFrom(text, end)
  return end
}

const vimWordEndCursor = (text: string, caret: number): number => {
  const end = vimWordEndExclusive(text, caret)
  return end > caret ? previousBoundary(text, end) : end
}

const beginningOfNextWord = (text: string, caret: number): number => {
  const first = firstNonWhitespaceFrom(text, caret)
  if (first === undefined) return text.length
  if (first !== caret) return first
  const end = endOfNextWordFrom(text, caret)
  if (end >= text.length) return text.length
  return firstNonWhitespaceFrom(text, end) ?? text.length
}

const beginningOfPreviousWord = (text: string, caret: number): number => {
  const before = graphemesOf(text).filter(grapheme => grapheme.end <= caret)
  let lastNonWhitespace = -1
  for (let index = before.length - 1; index >= 0; index--) {
    const grapheme = before[index]
    if (grapheme !== undefined && !/^\s$/u.test(grapheme.text)) {
      lastNonWhitespace = index
      break
    }
  }
  const found = before[lastNonWhitespace]
  if (found === undefined) return 0
  let runStart = 0
  for (let index = lastNonWhitespace; index >= 0; index--) {
    const grapheme = before[index]
    if (grapheme === undefined) break
    if (/^\s$/u.test(grapheme.text)) {
      runStart = grapheme.end
      break
    }
    runStart = grapheme.start
  }
  const runEnd = found.end
  const pieces = wordPieces(text.slice(runStart, runEnd))
  const last = pieces[pieces.length - 1]
  if (last === undefined) return runStart
  let start = runStart + last.start
  if (allSeparators(text.slice(runStart + last.start, runStart + last.end))) {
    for (let index = pieces.length - 2; index >= 0; index--) {
      const piece = pieces[index]
      if (piece === undefined || !allSeparators(text.slice(runStart + piece.start, runStart + piece.end))) break
      start = runStart + piece.start
    }
  }
  return start
}

const lineColumn = (text: string, bol: number, pos: number): number => graphemesOf(text).filter(grapheme => grapheme.start >= bol && grapheme.end <= pos).length

const positionAtColumn = (text: string, bol: number, eol: number, column: number): number => {
  const inLine = graphemesOf(text).filter(grapheme => grapheme.start >= bol && grapheme.end <= eol)
  if (inLine.length === 0) return bol
  return inLine[Math.min(column, inLine.length - 1)]?.start ?? bol
}

const moveVertical = (text: string, caret: number, direction: 'up' | 'down', count: number): number => {
  const startBol = lineStart(text, caret)
  const column = lineColumn(text, startBol, caret)
  let current = caret
  for (let index = 0; index < Math.max(1, count); index++) {
    const bol = lineStart(text, current)
    const eol = lineEnd(text, current)
    if (direction === 'up') {
      if (bol === 0) break
      const targetBol = lineStart(text, bol - 1)
      current = positionAtColumn(text, targetBol, lineEnd(text, targetBol), column)
    } else {
      if (eol === text.length) break
      const targetBol = eol + 1
      current = positionAtColumn(text, targetBol, lineEnd(text, targetBol), column)
    }
  }
  return current
}

const moveMotion = (text: string, caret: number, motion: VimMotionName, count: number): number => {
  if (motion === 'jump-top') return firstNonBlank(text, 0)
  if (motion === 'jump-bottom') return firstNonBlank(text, lineStart(text, text.length))
  if (motion === 'line-start') return lineStart(text, caret)
  if (motion === 'line-end') {
    let position = caret
    for (let index = 1; index < Math.max(1, count); index++) {
      const eol = lineEnd(text, position)
      if (eol >= text.length) break
      position = eol + 1
    }
    return currentLineEndCursor(text, position)
  }
  const horizontalBoundary = motion === 'left' ? lineStart(text, caret) : motion === 'right' ? currentLineEndCursor(text, caret) : undefined
  let current = caret
  for (let index = 0; index < Math.max(1, count); index++) {
    let next = current
    switch (motion) {
      case 'left':
        next = Math.max(previousBoundary(text, current), horizontalBoundary ?? 0)
        break
      case 'right':
        next = Math.max(current, Math.min(nextBoundary(text, current), horizontalBoundary ?? text.length))
        break
      case 'up':
        next = moveVertical(text, current, 'up', 1)
        break
      case 'down':
        next = moveVertical(text, current, 'down', 1)
        break
      case 'word-forward':
        next = beginningOfNextWord(text, current)
        break
      case 'word-backward':
        next = beginningOfPreviousWord(text, current)
        break
      case 'word-end':
        next = vimWordEndCursor(text, current)
        break
    }
    if (next === current) break
    current = next
  }
  return current
}

const targetForMotion = (text: string, caret: number, motion: VimMotionName, count: number): number => {
  if (count > 1) {
    if (motion === 'right') {
      let current = caret
      const eol = lineEnd(text, current)
      for (let index = 0; index < count; index++) {
        const next = Math.min(nextBoundary(text, current), eol)
        if (next === current) break
        current = next
      }
      return current
    }
    if (motion === 'word-forward') {
      const moved = moveMotion(text, caret, motion, count - 1)
      return Math.min(beginningOfNextWord(text, moved), lineEnd(text, moved))
    }
    const moved = moveMotion(text, caret, motion, count)
    if (motion === 'line-end') return lineEnd(text, moved)
    if (motion === 'word-end') return Math.min(nextBoundary(text, moved), text.length)
    return moved
  }
  switch (motion) {
    case 'left':
      return Math.max(previousBoundary(text, caret), lineStart(text, caret))
    case 'right':
      return nextBoundary(text, caret)
    case 'up':
      return moveVertical(text, caret, 'up', 1)
    case 'down':
      return moveVertical(text, caret, 'down', 1)
    case 'word-forward':
      return beginningOfNextWord(text, caret)
    case 'word-backward':
      return beginningOfPreviousWord(text, caret)
    case 'word-end':
      return vimWordEndExclusive(text, caret)
    case 'line-start':
      return lineStart(text, caret)
    case 'line-end':
      return lineEnd(text, caret)
    case 'jump-top':
      return firstNonBlank(text, 0)
    case 'jump-bottom':
      return firstNonBlank(text, lineStart(text, text.length))
  }
}

const linewiseRangeForVertical = (text: string, caret: number, motion: 'up' | 'down', count: number): TextRange | undefined => {
  const current = lineRangeWithNewline(text, caret)
  if (motion === 'down') {
    const range = countedLinesRange(text, caret, count + 1)
    return range.to > range.from ? range : undefined
  }
  let start = current.from
  for (let index = 0; index < count; index++) {
    if (start === 0) break
    start = lineStart(text, start - 1)
  }
  return current.to > start ? { from: start, to: current.to } : undefined
}

const matchingRanges = (text: string, query: string): ReadonlyArray<{ from: number; to: number }> => {
  if (query === '') return []
  const out: Array<{ from: number; to: number }> = []
  for (const grapheme of graphemesOf(text)) {
    if (!text.slice(grapheme.start).startsWith(query)) continue
    let end = text.length
    for (const candidate of graphemesOf(text)) {
      if (candidate.start < grapheme.start) continue
      if (candidate.end >= grapheme.start + query.length) {
        end = candidate.end
        break
      }
    }
    out.push({ from: grapheme.start, to: end })
  }
  return out
}

// ---------------------------------------------------------------------------
// Editing state and actions.
// ---------------------------------------------------------------------------

const snapshotOf = (session: Session): VimSnapshot => ({ text: session.text, caret: session.caret })

const pushUndo = (session: Session, snapshot: VimSnapshot): void => {
  session.vim.undo = [...session.vim.undo, snapshot]
  session.vim.redo = []
}

const commitPendingUndo = (session: Session): void => {
  const snapshot = session.vim.pendingUndo
  if (snapshot === null) return
  session.vim.pendingUndo = null
  pushUndo(session, snapshot)
}

const finishPending = (session: Session): void => {
  if (session.vim.changed && session.vim.pendingChange.length > 0) session.vim.lastChange = session.vim.pendingChange
  session.vim.pendingChange = []
  session.vim.changed = false
  session.vim.pendingUndo = null
}

const resetCounts = (session: Session): void => {
  session.vim.count = 0
  session.vim.operatorCount = 0
}

const countValue = (session: Session): number => Math.min(999, Math.max(1, session.vim.operatorCount) * Math.max(1, session.vim.count))

const replaceRangeRaw = (session: Session, from: number, to: number, insert: string): boolean => {
  const start = Math.max(0, Math.min(session.text.length, from))
  const end = Math.max(start, Math.min(session.text.length, to))
  const removed = end - start
  const inserted = insert.length
  if (removed === 0 && inserted === 0) return false
  const beforeCaret = session.caret
  const delta = inserted - removed
  session.text = session.text.slice(0, start) + insert + session.text.slice(end)
  session.caret = Math.min(session.text.length, beforeCaret < start ? beforeCaret : beforeCaret <= end ? start + inserted : beforeCaret + delta)
  session.caret = snapBoundary(session.text, session.caret)
  return true
}

const deleteRange = (session: Session, from: number, to: number, linewise: boolean): boolean => {
  if (from >= to) return false
  session.vim.register = { text: session.text.slice(from, to), linewise }
  replaceRangeRaw(session, from, to, '')
  return true
}

const yankRange = (session: Session, from: number, to: number, linewise: boolean): void => {
  if (from >= to) return
  session.vim.register = { text: session.text.slice(from, to), linewise }
}

const yankLineRange = (session: Session, from: number, to: number): void => {
  if (from >= to) {
    if (session.vim.mode === 'normal') session.vim.register = { text: '\n', linewise: true }
    return
  }
  yankRange(session, from, to, true)
}

const applyRangeOperator = (session: Session, operator: VimOperatorName, from: number, to: number): void => {
  if (operator === 'delete') deleteRange(session, from, to, false)
  else if (operator === 'yank') yankRange(session, from, to, false)
  else {
    deleteRange(session, from, to, false)
    session.vim.mode = 'insert'
  }
}

const applyLinewiseRange = (session: Session, operator: VimOperatorName, from: number, to: number, target: VimTarget, count: number): void => {
  const slice = session.text.slice(from, to)
  const newlines = countNewlines(slice)
  const selectedFinalEmpty =
    to === session.text.length &&
    (target._tag === 'Motion' && target.motion === 'up'
      ? session.caret === session.text.length
      : count + (target._tag === 'Motion' && target.motion === 'down' ? 1 : 0) > newlines)
  const appendFinalEmpty = selectedFinalEmpty && to > from && slice.endsWith('\n')
  if (operator === 'yank') yankLineRange(session, from, to)
  else if (operator === 'delete') deleteRange(session, from, to, true)
  else {
    yankRange(session, from, to, true)
    let end = to
    if (slice.endsWith('\n') && !selectedFinalEmpty) end -= 1
    replaceRangeRaw(session, from, end, '')
    session.vim.mode = 'insert'
  }
  if (appendFinalEmpty) session.vim.register = { text: session.vim.register.text + '\n', linewise: session.vim.register.linewise }
}

const jumpToBufferLine = (session: Session, last: boolean, operator: VimOperatorName | null): void => {
  if (operator !== null) {
    const current = lineRangeWithNewline(session.text, session.caret)
    const from = last ? current.from : 0
    const to = last ? session.text.length : current.to
    const slice = session.text.slice(from, to)
    const appendFinalEmpty = (last || session.caret === session.text.length) && to > from && slice.endsWith('\n')
    if (operator === 'yank') yankLineRange(session, from, to)
    else if (operator === 'delete') deleteRange(session, from, to, true)
    else {
      deleteRange(session, from, to, true)
      session.vim.mode = 'insert'
    }
    if (appendFinalEmpty) session.vim.register = { text: session.vim.register.text + '\n', linewise: session.vim.register.linewise }
    return
  }
  const start = last ? lineStart(session.text, session.text.length) : 0
  session.caret = firstNonBlank(session.text, start)
}

const findVimCharacter = (session: Session, motion: VimFindMotion, operator: VimOperatorName | null, target: string): boolean => {
  const origin = session.caret
  let found: { from: number; to: number } | undefined
  if (motion === 'forward' || motion === 'till-forward') {
    const eol = lineEnd(session.text, origin)
    if (origin >= eol) return false
    const start = nextBoundary(session.text, origin)
    for (const grapheme of graphemesOf(session.text)) {
      if (grapheme.start < start || grapheme.start >= eol) continue
      if (grapheme.text.startsWith(target)) {
        found = { from: grapheme.start, to: grapheme.end }
        break
      }
    }
  } else {
    const bol = lineStart(session.text, origin)
    const candidates = graphemesOf(session.text).filter(grapheme => grapheme.start >= bol && grapheme.end <= origin)
    for (let index = candidates.length - 1; index >= 0; index--) {
      const grapheme = candidates[index]
      if (grapheme !== undefined && grapheme.text.startsWith(target)) {
        found = { from: grapheme.start, to: grapheme.end }
        break
      }
    }
  }
  if (found === undefined) return false
  if (operator !== null) {
    let range: TextRange
    if (motion === 'forward') range = { from: origin, to: found.to }
    else if (motion === 'backward') range = { from: found.from, to: origin }
    else if (motion === 'till-forward') range = { from: origin, to: found.from }
    else range = { from: found.to, to: origin }
    if (operator === 'yank') session.caret = range.from
    applyRangeOperator(session, operator, range.from, range.to)
    return true
  }
  if (motion === 'forward' || motion === 'backward') session.caret = found.from
  else if (motion === 'till-forward') {
    const before = graphemesOf(session.text).findLast(grapheme => grapheme.end <= found.from)
    session.caret = before?.start ?? origin
  } else session.caret = found.to
  return true
}

const applySearch = (session: Session, query: string, direction: VimDirection, operator: VimOperatorName | null): boolean => {
  const origin = session.caret
  const starts = matchingRanges(session.text, query).map(range => range.from)
  if (starts.length === 0) return false
  let target: number
  if (direction === 'forward') {
    const after = starts.filter(position => position > origin)
    target = after[0] ?? starts[0] ?? origin
  } else {
    const before = starts.filter(position => position < origin)
    target = before[before.length - 1] ?? starts[starts.length - 1] ?? origin
  }
  if (operator !== null) {
    if (origin === target) return false
    let from = Math.min(origin, target)
    let to = Math.max(origin, target)
    const startLineStart = lineStart(session.text, from)
    const endsAtLineStart = to === lineStart(session.text, to)
    const linewise = endsAtLineStart && session.text.slice(startLineStart, from).trim() === ''
    if (linewise) from = startLineStart
    else if (endsAtLineStart) to -= 1
    if (operator === 'yank') session.caret = from
    applyRangeOperator(session, operator, from, to)
    if (linewise) {
      session.vim.register = { ...session.vim.register, linewise: true }
      if (operator === 'change') {
        replaceRangeRaw(session, from, from, '\n')
        session.caret = snapBoundary(session.text, from)
      }
    }
    return true
  }
  session.caret = snapBoundary(session.text, target)
  return true
}

const firstKeyChar = (key: KeyPress): string | undefined => {
  if (key.id !== 'char' || key.text === '') return undefined
  return Text.graphemes(key.text)[0]
}

const commandChar = (key: KeyPress): string | undefined => {
  if (key.id === 'char' && key.text !== '') return Array.from(key.text)[0]
  if (key.id === 'return' || key.id === 'enter') return '\n'
  return undefined
}

const applyOperator = (session: Session, operator: VimOperatorName, target: VimTarget, count: number): boolean => {
  if (target._tag === 'Line' && count === 1) {
    const bol = lineStart(session.text, session.caret)
    const eol = lineEnd(session.text, session.caret)
    if (operator === 'yank') {
      yankLineRange(session, bol, eol < session.text.length ? eol + 1 : eol)
      return true
    }
    if (operator === 'delete') {
      deleteRange(session, bol, eol < session.text.length ? eol + 1 : eol, true)
      return true
    }
    deleteRange(session, bol, eol, true)
    session.vim.mode = 'insert'
    return true
  }
  if (operator === 'change' && target._tag === 'Motion' && target.motion === 'word-forward') {
    let destination: number
    const current = session.text[session.caret] ?? ''
    if (current !== '' && !/^\s$/u.test(current)) {
      let end = session.caret
      for (let index = 0; index < count; index++) {
        const next = endOfNextWordFrom(session.text, end)
        if (next === end) break
        end = next
      }
      destination = end
    } else if (count === 1) {
      destination = Math.min(beginningOfNextWord(session.text, session.caret), lineEnd(session.text, session.caret))
    } else {
      destination = targetForMotion(session.text, session.caret, 'word-forward', count)
    }
    if (destination > session.caret) applyRangeOperator(session, 'change', session.caret, destination)
    else session.vim.mode = 'insert'
    return true
  }
  const vertical = target._tag === 'Motion' && (target.motion === 'up' || target.motion === 'down')
  if (operator === 'change' && vertical && target._tag === 'Motion') {
    if (
      (target.motion === 'up' && lineStart(session.text, session.caret) === 0) ||
      (target.motion === 'down' && lineEnd(session.text, session.caret) === session.text.length)
    )
      return false
  }
  if (vertical && target._tag === 'Motion' && (target.motion === 'up' || target.motion === 'down')) {
    const range = linewiseRangeForVertical(session.text, session.caret, target.motion, count)
    if (range === undefined) return true
    applyLinewiseRange(session, operator, range.from, range.to, target, count)
    return true
  }
  if (target._tag === 'Line') {
    const range = countedLinesRange(session.text, session.caret, count)
    applyLinewiseRange(session, operator, range.from, range.to, target, count)
    return true
  }
  if (target._tag !== 'Motion') return false
  const destination = targetForMotion(session.text, session.caret, target.motion, count)
  if (destination === session.caret) {
    if (operator === 'change' && target.motion === 'line-end') session.vim.mode = 'insert'
    return true
  }
  const from = Math.min(session.caret, destination)
  const to = Math.max(session.caret, destination)
  applyRangeOperator(session, operator, from, to)
  return true
}

const applyAction = (session: Session, action: VimAction, count: number): boolean => {
  if (action._tag === 'Insert') {
    switch (action.position) {
      case 'cursor':
        break
      case 'after':
        session.caret = nextBoundary(session.text, session.caret)
        break
      case 'line-start':
        session.caret = firstNonBlank(session.text, session.caret)
        break
      case 'line-end':
        session.caret = lineEnd(session.text, session.caret)
        break
      case 'open-above': {
        const bol = lineStart(session.text, session.caret)
        replaceRangeRaw(session, bol, bol, '\n')
        session.caret = snapBoundary(session.text, bol)
        break
      }
      case 'open-below': {
        const eol = lineEnd(session.text, session.caret)
        const atEnd = eol >= session.text.length
        const insertAt = atEnd ? eol : eol + 1
        replaceRangeRaw(session, insertAt, insertAt, '\n')
        session.caret = snapBoundary(session.text, atEnd ? insertAt + 1 : insertAt)
        break
      }
    }
    session.vim.mode = 'insert'
    session.vim.replaceStack = []
    return true
  }
  if (action._tag === 'EnterReplace') {
    session.vim.mode = 'replace'
    session.vim.replaceStack = []
    return true
  }
  if (action._tag === 'RestoreReplaced') return restoreReplaced(session)
  if (action._tag === 'Replace') {
    const eol = lineEnd(session.text, session.caret)
    if (session.caret >= eol) return false
    const start = session.caret
    const end = nextBoundary(session.text, start)
    replaceRangeRaw(session, start, end, action.char)
    session.caret = snapBoundary(session.text, start + (action.char === '\n' ? 1 : 0))
    return true
  }
  if (action._tag === 'ToggleCase') {
    let last: number | null = null
    let toggledAny = false
    for (let index = 0; index < Math.max(1, count); index++) {
      const grapheme = graphemesOf(session.text).find(each => each.start === session.caret)
      if (grapheme === undefined || grapheme.text.includes('\n')) break
      last = session.caret
      const codePoint = grapheme.text.codePointAt(0)
      if (codePoint === undefined) break
      const char = String.fromCodePoint(codePoint)
      const upper = char.toUpperCase()
      const lower = char.toLowerCase()
      const replacementChar = char === upper ? lower : upper
      const end = grapheme.end
      if (replacementChar !== char) {
        replaceRangeRaw(session, session.caret, session.caret + char.length, replacementChar)
        toggledAny = true
      }
      session.caret = snapBoundary(session.text, end + (replacementChar.length - char.length))
    }
    if (last === null) return false
    const next = graphemesOf(session.text).find(each => each.start === session.caret)
    if (next === undefined || next.text.includes('\n')) session.caret = snapBoundary(session.text, last)
    return toggledAny || last !== null
  }
  if (action._tag === 'Paste') {
    const register = session.vim.register
    if (register.text === '') return false
    if (register.linewise) {
      if (action.before && session.text === '') {
        const text = register.text.endsWith('\n') ? register.text.slice(0, -1) : register.text
        replaceRangeRaw(session, 0, 0, text)
        session.caret = 0
        return true
      }
      if (action.before) {
        const start = lineStart(session.text, session.caret)
        const text = register.text.endsWith('\n') ? register.text : `${register.text}\n`
        replaceRangeRaw(session, start, start, text)
        const first = firstNonBlank(session.text, start)
        const end = lineEnd(session.text, start)
        session.caret = first === end && end > start ? previousBoundary(session.text, end) : first
        return true
      }
      const eol = lineEnd(session.text, session.caret)
      if (session.text === '') {
        const text = register.text.endsWith('\n') ? register.text.slice(0, -1) : register.text
        replaceRangeRaw(session, 0, 0, text)
        session.caret = 0
        return true
      }
      if (eol < session.text.length) {
        const text = register.text.endsWith('\n') ? register.text : `${register.text}\n`
        replaceRangeRaw(session, eol + 1, eol + 1, text)
        session.caret = snapBoundary(session.text, eol + 1)
      } else {
        const text = register.text.endsWith('\n') ? register.text.slice(0, -1) : register.text
        replaceRangeRaw(session, eol, eol, `\n${text}`)
        session.caret = snapBoundary(session.text, eol + 1)
      }
      return true
    }
    if (action.before) {
      const start = session.caret
      replaceRangeRaw(session, start, start, register.text)
      session.caret = snapBoundary(
        session.text,
        register.text.includes('\n') ? start : Math.max(start, previousBoundary(session.text, start + register.text.length)),
      )
      return true
    }
    const insertAt = nextBoundary(session.text, session.caret)
    replaceRangeRaw(session, insertAt, insertAt, register.text)
    session.caret = snapBoundary(session.text, insertAt + register.text.length)
    return true
  }
  if (action._tag === 'Delete' || action._tag === 'Change') {
    const operator: VimOperatorName = action._tag === 'Change' ? 'change' : 'delete'
    let target = action.target
    if (count > 1) {
      if (target._tag === 'Character' && session.caret < lineEnd(session.text, session.caret)) target = { _tag: 'Motion', motion: 'right' }
      else if (target._tag === 'LineEnd') target = { _tag: 'Motion', motion: 'line-end' }
      else if (target._tag === 'Character' || target._tag === 'Line' || target._tag === 'Motion') {
        // The count travels with the motion.
      } else return false
    }
    const before = session.text
    if (target._tag === 'Character') {
      const eol = lineEnd(session.text, session.caret)
      if (session.caret < eol) {
        const end = nextBoundary(session.text, session.caret)
        deleteRange(session, session.caret, end, false)
      }
      if (operator === 'change') session.vim.mode = 'insert'
    } else if (target._tag === 'LineEnd') {
      const eol = lineEnd(session.text, session.caret)
      if (session.caret < eol) deleteRange(session, session.caret, eol, false)
      if (operator === 'change') session.vim.mode = 'insert'
    } else if (target._tag === 'Line' || target._tag === 'Motion') {
      if (!applyOperator(session, operator, target, count)) return false
    } else if (target._tag === 'TextObject') {
      const range = textObjectRange(session.text, session.caret, target.scope, target.object)
      if (range === undefined) return false
      applyRangeOperator(session, operator, range.from, range.to)
    } else if (target._tag === 'Find') {
      if (!findVimCharacter(session, target.motion, operator, target.char)) return false
    } else if (target._tag === 'Search') {
      if (!applySearch(session, target.query, target.direction, operator)) return false
    } else if (target._tag === 'Jump') {
      jumpToBufferLine(session, target.last, operator)
    }
    if (operator === 'change') return session.vim.mode === 'insert'
    return session.text !== before
  }
  return false
}

const restoreReplaced = (session: Session): boolean => {
  const steps = session.vim.replaceStack
  const step = steps[steps.length - 1]
  if (step === undefined) return false
  if (session.caret !== step.start + step.inserted) {
    session.vim.replaceStack = []
    return false
  }
  replaceRangeRaw(session, step.start, step.start + step.inserted, step.original)
  session.caret = snapBoundary(session.text, step.cursorBefore)
  session.vim.replaceStack = steps.slice(0, -1)
  return true
}

const replaceTextRaw = (session: Session, text: string): void => {
  for (const grapheme of Text.graphemes(text)) {
    const cursorBefore = session.caret
    const start = session.caret
    const atLineEnd = start >= lineEnd(session.text, start)
    const end = grapheme === '\n' || atLineEnd ? start : nextBoundary(session.text, start)
    const original = session.text.slice(start, end)
    replaceRangeRaw(session, start, end, grapheme)
    session.caret = snapBoundary(session.text, start + grapheme.length)
    session.vim.replaceStack = [...session.vim.replaceStack, { start, inserted: grapheme.length, original, cursorBefore }]
  }
}

const runActionEdit = (session: Session, action: VimAction, count: number): boolean => {
  if (session.replaying) return applyAction(session, action, count)
  const before = snapshotOf(session)
  session.vim.pending = noPending
  session.vim.pendingChange = [{ _tag: 'Action', action, count }]
  session.vim.changed = false
  const entering = action._tag === 'Insert' || action._tag === 'Change' || action._tag === 'EnterReplace'
  if (entering) session.vim.pendingUndo = before
  const ok = applyAction(session, action, count)
  if (!ok) {
    session.vim.pendingChange = []
    session.vim.changed = false
    if (entering) session.vim.pendingUndo = null
    return false
  }
  const textChanged = session.text !== before.text
  const countsChanged = action._tag === 'ToggleCase' || action._tag === 'Replace'
  if (entering) {
    if (textChanged) {
      commitPendingUndo(session)
      session.vim.changed = true
    }
    return true
  }
  if (textChanged || countsChanged) {
    session.vim.changed = true
    pushUndo(session, before)
    finishPending(session)
  } else {
    session.vim.pendingChange = []
    session.vim.changed = false
  }
  return true
}

const noteInserted = (session: Session, text: string, merge: boolean): void => {
  if (session.replaying) return
  commitPendingUndo(session)
  session.vim.changed = true
  const last = session.vim.pendingChange[session.vim.pendingChange.length - 1]
  if (merge && last !== undefined && last._tag === 'Text') {
    session.vim.pendingChange = [...session.vim.pendingChange.slice(0, -1), { _tag: 'Text', text: last.text + text }]
  } else {
    session.vim.pendingChange = [...session.vim.pendingChange, { _tag: 'Text', text }]
  }
}

const leaveInsertMode = (session: Session, record: boolean): void => {
  const bol = lineStart(session.text, session.caret)
  if (session.caret > bol) session.caret = Math.max(bol, previousBoundary(session.text, session.caret))
  session.vim.mode = 'normal'
  session.vim.pending = noPending
  session.vim.count = 0
  session.vim.operatorCount = 0
  session.vim.search = { ...session.vim.search, input: null }
  session.vim.replaceStack = []
  if (record) finishPending(session)
  else {
    session.vim.pendingChange = []
    session.vim.changed = false
    session.vim.pendingUndo = null
  }
}

const undo = (session: Session): void => {
  const snapshot = session.vim.undo[session.vim.undo.length - 1]
  if (snapshot === undefined) return
  session.vim.redo = [...session.vim.redo, snapshotOf(session)]
  session.vim.undo = session.vim.undo.slice(0, -1)
  session.text = snapshot.text
  session.caret = snapBoundary(session.text, snapshot.caret)
  session.vim.pending = noPending
  session.vim.pendingChange = []
  session.vim.changed = false
  session.vim.pendingUndo = null
  session.vim.replaceStack = []
  session.vim.mode = 'normal'
}

const redo = (session: Session): void => {
  const snapshot = session.vim.redo[session.vim.redo.length - 1]
  if (snapshot === undefined) return
  session.vim.undo = [...session.vim.undo, snapshotOf(session)]
  session.vim.redo = session.vim.redo.slice(0, -1)
  session.text = snapshot.text
  session.caret = snapBoundary(session.text, snapshot.caret)
  session.vim.pending = noPending
  session.vim.pendingChange = []
  session.vim.changed = false
  session.vim.pendingUndo = null
  session.vim.replaceStack = []
  session.vim.mode = 'normal'
}

const applyRecordedStep = (session: Session, step: VimRecorded): boolean => {
  if (step._tag === 'Text') {
    if (session.vim.mode === 'insert') {
      session.caret = snapBoundary(session.text, session.caret)
      replaceRangeRaw(session, session.caret, session.caret, step.text)
      return true
    }
    if (session.vim.mode === 'replace') {
      replaceTextRaw(session, step.text)
      return true
    }
    return false
  }
  if (step._tag === 'Key') {
    const field = FieldEditor.key({ text: session.text, caret: session.caret }, { id: step.keyId, text: step.keyText }, { multiline: true })
    if (field === undefined) return false
    session.text = field.text
    session.caret = snapBoundary(session.text, field.caret)
    return true
  }
  return applyAction(session, step.action, step.count)
}

const repeatLastChange = (session: Session): void => {
  const steps = session.vim.lastChange
  if (steps.length === 0) return
  const before = snapshotOf(session)
  session.vim.pending = noPending
  resetCounts(session)
  const wasReplaying = session.replaying
  session.replaying = true
  for (const step of steps) {
    if (!applyRecordedStep(session, step)) break
  }
  if (session.vim.mode === 'insert' || session.vim.mode === 'replace') leaveInsertMode(session, false)
  session.replaying = wasReplaying
  session.vim.pending = noPending
  resetCounts(session)
  session.vim.pendingChange = []
  session.vim.changed = false
  session.vim.pendingUndo = null
  session.vim.replaceStack = []
  if (session.text !== before.text) pushUndo(session, before)
}

// ---------------------------------------------------------------------------
// Normal, insert and replace key dispatch.
// ---------------------------------------------------------------------------

const digitOf = (key: KeyPress): number | null => {
  if (key.id !== 'char' || !/^[0-9]$/u.test(key.text)) return null
  const value = Number(key.text)
  return Number.isInteger(value) ? value : null
}

const applySearchMotion = (session: Session, reverse: boolean): void => {
  const last = session.vim.search
  const query = last.query
  if (query === '') {
    session.vim.pending = noPending
    resetCounts(session)
    return
  }
  const direction: VimDirection = reverse ? (last.direction === 'forward' ? 'backward' : 'forward') : last.direction
  const operator = session.vim.pending._tag === 'Operator' ? session.vim.pending.operator : null
  session.vim.pending = noPending
  if (operator === null) applySearch(session, query, direction, null)
  else if (operator === 'yank') applySearch(session, query, direction, 'yank')
  else
    runActionEdit(
      session,
      operator === 'delete'
        ? { _tag: 'Delete', target: { _tag: 'Search', query, direction } }
        : { _tag: 'Change', target: { _tag: 'Search', query, direction } },
      countValue(session),
    )
  resetCounts(session)
}

const handleSearchInput = (session: Session, key: KeyPress): boolean => {
  const input = session.vim.search.input
  if (input === null) return false
  if (key.id === 'escape' || key.id === 'ctrl+c') {
    session.vim.search = { ...session.vim.search, input: null }
    session.vim.pending = noPending
    resetCounts(session)
    return true
  }
  if (key.id === 'backspace') {
    if (input.text === '') {
      session.vim.search = { ...session.vim.search, input: null }
      session.vim.pending = noPending
      resetCounts(session)
      return true
    }
    const graphemes = [...Text.graphemes(input.text)]
    graphemes.pop()
    session.vim.search = { ...session.vim.search, input: { direction: input.direction, text: graphemes.join('') } }
    return true
  }
  if (key.id === 'return' || key.id === 'enter') {
    const query = input.text === '' ? session.vim.search.query : input.text
    const direction = input.direction
    const pending = session.vim.pending
    let operator: VimOperatorName | null = null
    if (pending._tag === 'Operator') operator = pending.operator
    session.vim.pending = noPending
    session.vim.search = { query, direction, input: null }
    if (operator === null) applySearch(session, query, direction, null)
    else if (operator === 'yank') applySearch(session, query, direction, 'yank')
    else
      runActionEdit(
        session,
        operator === 'delete'
          ? { _tag: 'Delete', target: { _tag: 'Search', query, direction } }
          : { _tag: 'Change', target: { _tag: 'Search', query, direction } },
        countValue(session),
      )
    resetCounts(session)
    return true
  }
  if (key.id === 'char') {
    session.vim.search = { ...session.vim.search, input: { direction: input.direction, text: input.text + key.text } }
    return true
  }
  return true
}

const lookup = <A>(table: Readonly<Record<string, A>>, key: string | undefined): A | undefined => (key === undefined ? undefined : table[key])

const ARROW_MOTIONS = { left: 'left', right: 'right', up: 'up', down: 'down' } satisfies Readonly<Record<string, VimMotionName>>
const NORMAL_MOTIONS = {
  h: 'left',
  l: 'right',
  k: 'up',
  j: 'down',
  w: 'word-forward',
  b: 'word-backward',
  e: 'word-end',
  '0': 'line-start',
  $: 'line-end',
} satisfies Readonly<Record<string, VimMotionName>>
const FIND_MOTIONS = {
  f: 'forward',
  F: 'backward',
  t: 'till-forward',
  T: 'till-backward',
} satisfies Readonly<Record<string, VimFindMotion>>
const TEXT_OBJECTS = {
  w: 'word',
  W: 'big-word',
  '(': 'paren',
  ')': 'paren',
  b: 'paren',
  '[': 'bracket',
  ']': 'bracket',
  '{': 'brace',
  '}': 'brace',
  B: 'brace',
  '"': 'double-quote',
  "'": 'single-quote',
  '`': 'backtick',
} satisfies Readonly<Record<string, VimTextObjectName>>
const INSERT_POSITIONS = {
  i: 'cursor',
  a: 'after',
  A: 'line-end',
  I: 'line-start',
  o: 'open-below',
  O: 'open-above',
} satisfies Readonly<Record<string, VimInsertPosition>>

const handleOperator = (session: Session, operator: VimOperatorName, key: KeyPress): boolean => {
  const char = firstKeyChar(key)
  const arrow = lookup(ARROW_MOTIONS, key.id)
  if (char === 'd' && operator === 'delete') {
    runActionEdit(session, { _tag: 'Delete', target: { _tag: 'Line' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'y' && operator === 'yank') {
    applyOperator(session, 'yank', { _tag: 'Line' }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'c' && operator === 'change') {
    runActionEdit(session, { _tag: 'Change', target: { _tag: 'Line' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'i' || char === 'a') {
    session.vim.pending = { _tag: 'TextObject', operator, scope: char === 'i' ? 'inner' : 'around' }
    return true
  }
  const findMotion = lookup(FIND_MOTIONS, char)
  if (findMotion !== undefined) {
    session.vim.pending = { _tag: 'Find', motion: findMotion, operator }
    return true
  }
  if (char === 'G') {
    if (operator === 'yank') jumpToBufferLine(session, true, 'yank')
    else
      runActionEdit(
        session,
        operator === 'delete' ? { _tag: 'Delete', target: { _tag: 'Jump', last: true } } : { _tag: 'Change', target: { _tag: 'Jump', last: true } },
        countValue(session),
      )
    resetCounts(session)
    return true
  }
  if (char === 'g') {
    session.vim.pending = { _tag: 'JumpPrefix', operator }
    return true
  }
  const motion = arrow ?? lookup(NORMAL_MOTIONS, char)
  if (motion !== undefined) {
    if (operator === 'yank') applyOperator(session, 'yank', { _tag: 'Motion', motion }, countValue(session))
    else
      runActionEdit(
        session,
        operator === 'delete' ? { _tag: 'Delete', target: { _tag: 'Motion', motion } } : { _tag: 'Change', target: { _tag: 'Motion', motion } },
        countValue(session),
      )
    resetCounts(session)
    return true
  }
  resetCounts(session)
  return true
}

const handleTextObject = (session: Session, operator: VimOperatorName, scope: VimScope, key: KeyPress): boolean => {
  const char = firstKeyChar(key)
  const object = lookup(TEXT_OBJECTS, char)
  if (object !== undefined) {
    const target: VimTarget = { _tag: 'TextObject', scope, object }
    if (operator === 'yank') applyOperator(session, 'yank', target, countValue(session))
    else runActionEdit(session, operator === 'delete' ? { _tag: 'Delete', target } : { _tag: 'Change', target }, countValue(session))
  }
  resetCounts(session)
  return true
}

const handleReplaceCommand = (session: Session, key: KeyPress): boolean => {
  const char = commandChar(key)
  if (char !== undefined) runActionEdit(session, { _tag: 'Replace', char }, countValue(session))
  resetCounts(session)
  return true
}

const handleFindCommand = (session: Session, motion: VimFindMotion, operator: VimOperatorName | null, key: KeyPress): boolean => {
  const char = commandChar(key)
  if (char !== undefined) {
    if (operator === 'yank') findVimCharacter(session, motion, 'yank', char)
    else if (operator === null) findVimCharacter(session, motion, null, char)
    else
      runActionEdit(
        session,
        operator === 'delete' ? { _tag: 'Delete', target: { _tag: 'Find', motion, char } } : { _tag: 'Change', target: { _tag: 'Find', motion, char } },
        countValue(session),
      )
  }
  resetCounts(session)
  return true
}

const handleJumpCommand = (session: Session, operator: VimOperatorName | null, key: KeyPress): boolean => {
  const char = firstKeyChar(key)
  if (char === 'g') {
    if (operator === 'yank') jumpToBufferLine(session, false, 'yank')
    else if (operator === null) jumpToBufferLine(session, false, null)
    else
      runActionEdit(
        session,
        operator === 'delete' ? { _tag: 'Delete', target: { _tag: 'Jump', last: false } } : { _tag: 'Change', target: { _tag: 'Jump', last: false } },
        countValue(session),
      )
  }
  resetCounts(session)
  return true
}

const handleInsert = (session: Session, key: KeyPress): boolean => {
  if (key.id === 'escape') {
    leaveInsertMode(session, true)
    return true
  }
  if (key.id === 'char') {
    replaceRangeRaw(session, session.caret, session.caret, key.text)
    session.vim.replaceStack = []
    noteInserted(session, key.text, true)
    return true
  }
  if (key.id === 'ctrl+j' || key.id === 'enter') {
    replaceRangeRaw(session, session.caret, session.caret, '\n')
    session.vim.replaceStack = []
    noteInserted(session, '\n', true)
    return true
  }
  const beforeText = session.text
  const beforeCaret = session.caret
  const field = FieldEditor.key({ text: session.text, caret: session.caret }, key, { multiline: true })
  if (field !== undefined) {
    session.text = field.text
    session.caret = snapBoundary(session.text, field.caret)
    session.vim.replaceStack = []
    if (!session.replaying) {
      if (session.text !== beforeText) {
        if (session.vim.pendingUndo !== null) commitPendingUndo(session)
        session.vim.changed = true
      }
      if (session.text !== beforeText || session.caret !== beforeCaret) {
        session.vim.pendingChange = [...session.vim.pendingChange, { _tag: 'Key', keyId: key.id, keyText: key.text }]
      }
    }
  }
  return true
}

const handleReplace = (session: Session, key: KeyPress): boolean => {
  if (key.id === 'escape') {
    leaveInsertMode(session, true)
    return true
  }
  if (key.id === 'char') {
    replaceTextRaw(session, key.text)
    noteInserted(session, key.text, false)
    return true
  }
  if (key.id === 'ctrl+j' || key.id === 'enter') {
    replaceTextRaw(session, '\n')
    noteInserted(session, '\n', false)
    return true
  }
  if (key.id === 'backspace' && restoreReplaced(session)) {
    if (!session.replaying) {
      session.vim.changed = true
      session.vim.pendingChange = [...session.vim.pendingChange, { _tag: 'Action', action: { _tag: 'RestoreReplaced' }, count: 1 }]
    }
    return true
  }
  const beforeText = session.text
  const beforeCaret = session.caret
  const field = FieldEditor.key({ text: session.text, caret: session.caret }, key, { multiline: true })
  if (field !== undefined) {
    session.text = field.text
    session.caret = snapBoundary(session.text, field.caret)
    session.vim.replaceStack = []
    if (!session.replaying) {
      if (session.text !== beforeText) {
        if (session.vim.pendingUndo !== null) commitPendingUndo(session)
        session.vim.changed = true
      }
      if (session.text !== beforeText || session.caret !== beforeCaret) {
        session.vim.pendingChange = [...session.vim.pendingChange, { _tag: 'Key', keyId: key.id, keyText: key.text }]
      }
    }
  }
  return true
}

const handleNormal = (session: Session, key: KeyPress): boolean => {
  if (session.vim.search.input !== null) return handleSearchInput(session, key)
  if (key.id === 'escape') {
    session.vim.pending = noPending
    resetCounts(session)
    session.vim.search = { ...session.vim.search, input: null }
    return true
  }
  const pending = session.vim.pending
  const digit = digitOf(key)
  if ((pending._tag === 'None' || pending._tag === 'Operator') && digit !== null && (digit !== 0 || session.vim.count > 0)) {
    session.vim.count = Math.min(999, session.vim.count * 10 + digit)
    return true
  }
  const char = firstKeyChar(key)
  if ((pending._tag === 'None' || pending._tag === 'Operator') && char === '/') {
    if (pending._tag === 'None' && session.text === '') {
      const ok = runActionEdit(session, { _tag: 'Insert', position: 'cursor' }, 1)
      if (ok) {
        replaceRangeRaw(session, session.caret, session.caret, '/')
        noteInserted(session, '/', true)
      }
      resetCounts(session)
      return true
    }
    session.vim.search = { ...session.vim.search, input: { direction: 'forward', text: '' } }
    resetCounts(session)
    return true
  }
  if ((pending._tag === 'None' || pending._tag === 'Operator') && char === '?') {
    session.vim.search = { ...session.vim.search, input: { direction: 'backward', text: '' } }
    resetCounts(session)
    return true
  }
  if ((pending._tag === 'None' || pending._tag === 'Operator') && (char === 'n' || char === 'N')) {
    applySearchMotion(session, char === 'N')
    return true
  }
  session.vim.pending = noPending
  if (pending._tag === 'Operator') return handleOperator(session, pending.operator, key)
  if (pending._tag === 'TextObject') return handleTextObject(session, pending.operator, pending.scope, key)
  if (pending._tag === 'Replace') return handleReplaceCommand(session, key)
  if (pending._tag === 'Find') return handleFindCommand(session, pending.motion, pending.operator, key)
  if (pending._tag === 'JumpPrefix') return handleJumpCommand(session, pending.operator, key)
  const arrow = lookup(ARROW_MOTIONS, key.id)
  if (arrow !== undefined) {
    session.caret = moveMotion(session.text, session.caret, arrow, countValue(session))
    resetCounts(session)
    return true
  }
  if (key.id === 'insert') {
    runActionEdit(session, { _tag: 'Insert', position: 'cursor' }, countValue(session))
    resetCounts(session)
    return true
  }
  if (key.id === 'ctrl+r') {
    redo(session)
    resetCounts(session)
    return true
  }
  if (char === undefined) {
    resetCounts(session)
    return true
  }
  const motion = lookup(NORMAL_MOTIONS, char)
  if (motion !== undefined) {
    session.caret = moveMotion(session.text, session.caret, motion, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'G') {
    jumpToBufferLine(session, true, null)
    resetCounts(session)
    return true
  }
  if (char === 'g') {
    session.vim.pending = { _tag: 'JumpPrefix', operator: null }
    resetCounts(session)
    return true
  }
  const insertPosition = lookup(INSERT_POSITIONS, char)
  if (insertPosition !== undefined) {
    runActionEdit(session, { _tag: 'Insert', position: insertPosition }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'R') {
    runActionEdit(session, { _tag: 'EnterReplace' }, countValue(session))
    resetCounts(session)
    return true
  }
  const findMotion = lookup(FIND_MOTIONS, char)
  if (findMotion !== undefined) {
    session.vim.pending = { _tag: 'Find', motion: findMotion, operator: null }
    return true
  }
  if (char === 'r') {
    if (session.caret < lineEnd(session.text, session.caret)) session.vim.pending = { _tag: 'Replace' }
    else resetCounts(session)
    return true
  }
  if (char === 'x') {
    runActionEdit(session, { _tag: 'Delete', target: { _tag: 'Character' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'X') {
    runActionEdit(session, { _tag: 'Delete', target: { _tag: 'Motion', motion: 'left' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 's') {
    runActionEdit(session, { _tag: 'Change', target: { _tag: 'Character' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'S') {
    runActionEdit(session, { _tag: 'Change', target: { _tag: 'Line' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'D') {
    runActionEdit(session, { _tag: 'Delete', target: { _tag: 'LineEnd' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'C') {
    runActionEdit(session, { _tag: 'Change', target: { _tag: 'LineEnd' } }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'Y') {
    applyOperator(session, 'yank', { _tag: 'Line' }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === 'p' || char === 'P') {
    runActionEdit(session, { _tag: 'Paste', before: char === 'P' }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === '~') {
    runActionEdit(session, { _tag: 'ToggleCase' }, countValue(session))
    resetCounts(session)
    return true
  }
  if (char === '.') {
    repeatLastChange(session)
    resetCounts(session)
    return true
  }
  if (char === 'd' || char === 'y' || char === 'c') {
    const operator: VimOperatorName = char === 'd' ? 'delete' : char === 'y' ? 'yank' : 'change'
    session.vim.operatorCount = Math.max(1, session.vim.count)
    session.vim.count = 0
    session.vim.pending = { _tag: 'Operator', operator }
    return true
  }
  if (char === 'u') {
    undo(session)
    resetCounts(session)
    return true
  }
  resetCounts(session)
  return true
}

const keyResult = (session: Session, original: Field, handled: boolean): VimResult => {
  const caret = snapBoundary(session.text, session.caret)
  const composer: Field = caret === original.caret && session.text === original.text && original.anchor === undefined ? original : { text: session.text, caret }
  return { composer, vim: stateOf(session.vim), handled }
}

const key = (composer: Field, state: VimState, press: KeyPress): VimResult => {
  if (!state.enabled) return { composer, vim: state, handled: false }
  const session: Session = {
    text: composer.text,
    caret: snapBoundary(composer.text, composer.caret),
    vim: draftOf(state),
    replaying: false,
  }
  let handled = true
  if (session.vim.mode === 'insert') handled = handleInsert(session, press)
  else if (session.vim.mode === 'replace') handled = handleReplace(session, press)
  else handled = handleNormal(session, press)
  return keyResult(session, composer, handled)
}

const pasteText = (composer: Field, state: VimState, text: string): VimResult => {
  if (!state.enabled) return { composer, vim: state, handled: false }
  const session: Session = {
    text: composer.text,
    caret: snapBoundary(composer.text, composer.caret),
    vim: draftOf(state),
    replaying: false,
  }
  if (session.vim.mode === 'replace') {
    replaceTextRaw(session, text)
    noteInserted(session, text, false)
  } else if (session.vim.mode === 'insert') {
    replaceRangeRaw(session, session.caret, session.caret, text)
    noteInserted(session, text, true)
  } else {
    replaceRangeRaw(session, session.caret, session.caret, text)
  }
  return keyResult(session, composer, true)
}

export class Vim {
  static readonly initial = initialVim
  static readonly withEnabled = withEnabled
  static readonly afterSubmit = afterSubmit
  static readonly clearPending = clearPending
  static readonly afterExternalEdit = afterExternalEdit
  static readonly key = key
  static readonly paste = pasteText
}
