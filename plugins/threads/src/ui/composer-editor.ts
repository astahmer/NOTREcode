/**
 * The thread composer's field: a plain-text editor whose picked references are atomic inline nodes, as DSH's composer
 * draws them (`@dshfiles/rich-composer`'s Lexical editor and its `ReferenceChipNode`, MIT): accent text with an icon, the
 * width of what it says, never the width of its token. A textarea cannot draw that, because its text is the raw token
 * (`@thread:<uuid>`) and its caret sits where that token's characters are; a chip drawn over it is either as wide as the
 * token or leaves the caret beside the wrong letter.
 *
 * The wire format does not change: `value` is the draft as text, every reference written as its token
 * (`@notrecode/runtime-contracts/mention-tokens`), and `selectionStart`, `selectionEnd` and `setSelectionRange` count in
 * that text, where a reference is as long as its token and a caret is never inside one. The drafts store, the shared
 * draft's CRDT, the other people's carets, the `@` list and the agent loop read and write that string as they read a
 * textarea's. The browser keeps what an editor owes a person: the caret, selection, IME composition, a phone's
 * keyboard and its autocorrect. Undo and Redo are the editor's own (`#step`). A paste inserts plain text.
 *
 * The element is defined with the composer's own chunk, so the field types at once; it draws no reference until the
 * `@` completion's chunk hands it `references` (how a token reads, or `null` for one that stays text). A token the
 * draft ends on is still being typed and stays text until something follows it.
 *
 * A reference is reached from the keyboard as Notion and Linear reach theirs: an arrow that would step over it picks it
 * first (`data-picked`, the browser's selection around it), Enter or Space then opens its card (`mentionOpen`, which
 * `mention-card.ts` answers), Escape closes the card and puts the caret back in the text after it, and the next arrow
 * steps past it. Typing or Backspace while it is picked replaces or deletes it, as with any selection.
 *
 * A long draft (`blocksFrom`) is drawn in blocks of whole lines. A browser lays out the whole block a letter is typed in,
 * so in one block of a million characters each key waited for all of them (`verification/bench/web-frame`, `--draft`).
 * Only the drawing is split: the draft is the same text, and an edit that reaches past one block is the editor's own
 * (`#acrossBlocks`), since a browser would join the two blocks its own way.
 */
import { Mentions, type MentionSpan } from '@notrecode/runtime-contracts/mention-tokens'
import { type ComposerOffer, ComposerSuggestions } from '@notrecode/runtime-contracts/composer-suggestions'
import { CopiedMessages } from '@notrecode/web-plugin/copied-message'
import { Attachments } from '@notrecode/threads/web/attachments'
import { composerDrafted, composerEditorTag, composerRecalled, composerSent, mentionClose, mentionOpen } from '@notrecode/threads/web/composer-field'
import { type DraftCaret, type DraftEdit, ImageDraft } from '@notrecode/threads/web/image-draft'
import { type ListEdit, MarkdownLists } from './markdown-lists.ts'

/** How one token reads: its face's nodes, or `null` when its kind stays text. */
export type ReferenceRenderer = (span: MentionSpan) => Node | null

/** A point in the draft's DOM: a text node and an offset in it, or the editor and a child index. */
interface DomPoint {
  readonly node: Node
  readonly offset: number
}

/** One reference of the draft to draw: where its token stands, and what it reads as. */
interface ReferenceFace {
  readonly start: number
  readonly end: number
  readonly face: Node
}

const isReference = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.dataset.token !== undefined

/** From this many characters a draft is drawn in blocks; below it one text costs a key press nothing a person notices. */
const blocksFrom = 20_000
/** A block ends at the first line break after this many characters: about 40 lines. */
const blockLength = 2_000

/** A run of whole lines of a long draft: its text ends with its last line break, and it adds none of its own. */
const isBlock = (node: Node): node is HTMLDivElement => node instanceof HTMLDivElement && node.dataset.block !== undefined

/**
 * The `<br>` that ends the field: ours, for a draft that ends in a line break to show its empty last line, or the one a
 * browser leaves after a deletion to keep the line's height. A block's last `<br>` draws no line of its own.
 */
const isTail = (node: Node): boolean =>
  node instanceof HTMLBRElement &&
  (node.dataset.tail !== undefined ||
    (node.nextSibling === null && node.parentElement !== null && (node.parentElement.localName === composerEditorTag || isBlock(node.parentElement))))

/**
 * A reference that starts a line has no text before it on that line, so a browser has nowhere to put the caret left of it:
 * a click lands after it and Backspace there cannot join the line with the one above (owner 2026-12-11). A zero-width
 * space in its own text node before it is that place; it is no character of the draft.
 */
const caretStop = '\u200B'

/** How many draft characters `offset` of a text node stands after: a caret stop counts for none. */
const draftLength = (text: string, offset: number) => text.slice(0, offset).replaceAll(caretStop, '').length

/** The offset in a text node that stands after `length` draft characters, past any caret stop there. */
const domOffset = (text: string, length: number) => {
  let index = 0
  for (let seen = 0; index < text.length && seen < length; index++) if (text[index] !== caretStop) seen++
  while (text[index] === caretStop) index++
  return index
}

/** The text a node stands for in the draft: a reference its token, a line break `\n`, a block its lines. */
const textOf = (node: Node): string => {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replaceAll(caretStop, '')
  if (isReference(node)) return node.dataset.token ?? ''
  if (isTail(node)) return ''
  if (node instanceof HTMLBRElement) return '\n'
  let text = ''
  for (const child of node.childNodes) text += textOf(child)
  if (isBlock(node)) return text
  // A block the browser wrapped a line in (Enter in an editor that ignores plain-text editing) is a line of its own.
  return node instanceof HTMLDivElement || node instanceof HTMLParagraphElement ? `\n${text}` : text
}

/**
 * The tokens that may be drawn as references: all but one the person may still be typing, the one the draft ends on or
 * the caret (`typingAt`) stands right after, unless it is a reference already (`kept`, as `offset:token`), which
 * deleting what followed it does not undo.
 */
const tokenSpans = (input: { readonly value: string; readonly kept: ReadonlySet<string>; readonly typingAt: number }): ReadonlyArray<MentionSpan> =>
  Mentions.spans(input.value).filter(
    span => (span.end < input.value.length && span.end !== input.typingAt) || input.kept.has(`${span.start}:${input.value.slice(span.start, span.end)}`),
  )

/** The text of a block that is nothing but text, with whether it draws the draft's empty last line; null for any other. */
const plainBlock = (node: Node): { readonly text: string; readonly tail: boolean } | null => {
  const [text, tail, ...rest] = node.childNodes
  if (!isBlock(node) || text?.nodeType !== Node.TEXT_NODE || rest.length > 0 || (tail !== undefined && !isTail(tail))) return null
  return { text: textOf(text), tail: tail !== undefined }
}

const nothingKept: ReadonlySet<string> = new Set()

/** Whether `token` still reads as the one reference at `start` of `value`, or a word beside it made it another token. */
const standsAt = (value: string, start: number, token: string): boolean =>
  Mentions.spans(value).some(span => span.start === start && value.slice(span.start, span.end) === token) ||
  [...value.matchAll(ImageDraft.pattern)].some(match => match.index === start && match[0] === token)

const spacings: ReadonlyArray<readonly [left: boolean, right: boolean]> = [
  [false, true],
  [true, false],
  [true, true],
]

/**
 * The sides of a reference at `start` that need a space so a word typed against it stays a word of its own
 * (`@Image1x` → `@Image1 x`, `x@thread:t2` → `x @thread:t2`); null when it stands as it is.
 */
const apart = (value: string, start: number, token: string): { readonly left: boolean; readonly right: boolean } | null => {
  if (standsAt(value, start, token)) return null
  const end = start + token.length
  const spaced = (left: boolean, right: boolean) => `${value.slice(0, start)}${left ? ' ' : ''}${token}${right ? ' ' : ''}${value.slice(end)}`
  for (const [left, right] of spacings) if (standsAt(spaced(left, right), left ? start + 1 : start, token)) return { left, right }
  return null
}

/** One state of the draft the editor's Undo and Redo step between. */
interface DraftState {
  readonly value: string
  readonly selection: readonly [number, number]
}

const historyLimit = 200

/** How many characters two drafts share at their end. */
const commonEnd = (left: string, right: string): number => {
  const most = Math.min(left.length, right.length)
  let shared = 0
  while (shared < most && left[left.length - 1 - shared] === right[right.length - 1 - shared]) shared++
  return shared
}

/** The history step a key asks for: Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z, and Ctrl+Y as Windows has it. */
const historyKey = (event: KeyboardEvent): 'undo' | 'redo' | null => {
  if (event.altKey || event.isComposing || !(event.metaKey || event.ctrlKey)) return null
  const key = event.key.toLowerCase()
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo'
  return key === 'y' && event.ctrlKey && !event.shiftKey ? 'redo' : null
}

const plainKey = (event: KeyboardEvent) => !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing

/** The sent drafts a field gives up: how many so far, and the text of the last ones. */
interface SentDrafts {
  readonly count: number
  readonly texts: ReadonlyArray<string>
}

/** The sent drafts still in front of the words of a field that gave up `reached` of them. */
export const inFront = (gone: SentDrafts, reached: number): ReadonlyArray<string> =>
  reached >= gone.count ? [] : gone.texts.slice(Math.max(0, gone.texts.length - (gone.count - reached)))

export class ComposerEditor extends HTMLElement {
  static readonly tag = composerEditorTag
  static readonly drafted = composerDrafted
  static readonly recalled = composerRecalled
  static readonly openedImage = 'draft-open-image'
  /** Escape left the text a plugin offers (`ComposerSuggestion`): the composer hides it until the run or draft moves on. */
  static readonly dismissedSuggestion = 'draft-suggestion-dismiss'

  /**
   * The draft is an earlier message ↑ recalled and still unedited (DSH's prompt recall): ↑ on its first line goes older,
   * ↓ on its last line newer, Escape back to the empty draft. With an empty draft ↑ starts the recall.
   */
  recalling = false

  #references: ReferenceRenderer | null = null
  #images: ReadonlyArray<string> = []
  /** The selection in draft offsets, kept while focus is elsewhere, as a textarea keeps its own. */
  #selection: readonly [number, number] = [0, 0]
  #composing = false
  /** A press is focusing the field: the browser puts the caret where it landed, so the kept selection must not. */
  #pressed = false
  /** The reference an arrow picked: Enter or Space opens its card, Escape goes back to the text. */
  #picked: HTMLElement | null = null
  /**
   * The editor's own Undo history: the field redraws its references by rebuilding its DOM, which the browser's Undo
   * cannot step over, so a chip Backspace removed never came back (owner 2026-12-18).
   */
  #undo: Array<DraftState> = []
  #redo: Array<DraftState> = []
  #current: DraftState = { value: '', selection: [0, 0] }
  /** The last step recorded is a word being typed: the next letter joins it, as a browser's Undo groups typing. */
  #typingWord = false
  /** How many sent drafts the field gave up (`sentDrafts`); every draft it reports says so. */
  #gone = 0
  /** The selection when the edit under way began: where Undo puts the caret back. */
  #before: readonly [number, number] | null = null
  /** The text a plugin offers here (`ComposerSuggestion`), as the composer chose it: drawn grey, Tab or → takes it. */
  #offer: ComposerOffer | null = null

  connectedCallback() {
    // A value the page wrote before the element was defined is an own property that hides the accessor below.
    const early = Object.getOwnPropertyDescriptor(this, 'value')
    if (early !== undefined) {
      Reflect.deleteProperty(this, 'value')
      this.value = String(early.value ?? '')
    }
    if (this.contentEditable !== 'false' || !this.hasAttribute('contenteditable')) this.#editable(true)
    // A textbox that offers mentions and commands as you type: the composer's list says when it shows (`mention-composer.ts`).
    this.setAttribute('role', 'combobox')
    this.setAttribute('aria-multiline', 'true')
    this.setAttribute('aria-autocomplete', 'list')
    this.setAttribute('aria-haspopup', 'listbox')
    if (!this.hasAttribute('aria-expanded')) this.setAttribute('aria-expanded', 'false')
    this.spellcheck = true
    this.addEventListener('beforeinput', this.#onBeforeInput)
    this.addEventListener('input', this.#onInput)
    this.addEventListener('paste', this.#onPaste)
    this.addEventListener('compositionstart', this.#onCompositionStart)
    this.addEventListener('compositionend', this.#onCompositionEnd)
    this.addEventListener('pointerdown', this.#onPress)
    this.addEventListener('focus', this.#onFocus)
    this.addEventListener('blur', this.#onBlur)
    // The window's capture phase: the page's views bind their keys in a capture listener on their root, which runs
    // before this element's own, and a picked reference's Enter must reach no Send binding.
    globalThis.addEventListener('keydown', this.#onKey, { capture: true })
    globalThis.document.addEventListener('selectionchange', this.#onSelection)
    this.#markEmpty()
  }

  disconnectedCallback() {
    this.removeEventListener('beforeinput', this.#onBeforeInput)
    this.removeEventListener('input', this.#onInput)
    this.removeEventListener('paste', this.#onPaste)
    this.removeEventListener('compositionstart', this.#onCompositionStart)
    this.removeEventListener('compositionend', this.#onCompositionEnd)
    this.removeEventListener('pointerdown', this.#onPress)
    this.removeEventListener('focus', this.#onFocus)
    this.removeEventListener('blur', this.#onBlur)
    globalThis.removeEventListener('keydown', this.#onKey, { capture: true })
    globalThis.document.removeEventListener('selectionchange', this.#onSelection)
  }

  /** The draft as text, each reference as its token. */
  get value(): string {
    let text = ''
    for (const child of this.childNodes) text += textOf(child)
    return text
  }

  /**
   * Puts a draft in the field; the caret goes to its end while the field has focus, and the Undo history starts again,
   * as a textarea's do.
   */
  set value(next: string) {
    if (next === this.value) return
    this.#render(next)
    const end = next.length
    this.#selection = [end, end]
    this.#undo = []
    this.#redo = []
    this.#typingWord = false
    this.#current = { value: next, selection: [end, end] }
    if (this.#focused()) this.setSelectionRange(end, end)
  }

  /**
   * The offer the composer shows: an `empty` one where the placeholder stands (`data-suggestion`), a `typing` one after
   * the draft's last letter while the caret is there (`data-suggestion-after`). The field's style draws both.
   */
  set suggestion(offer: ComposerOffer | null) {
    this.#offer = offer
    this.#drawSuggestion()
  }

  get suggestion(): ComposerOffer | null {
    return this.#offer
  }

  /** Whether the offer is drawn now: not while an IME composes or the `@` or `/` list is open, a completion only at the end. */
  #suggestionDrawn(): boolean {
    if (this.#offer === null) return false
    const value = this.value
    // The kept selection, which `#onSelection` refreshes: reading the page's one here would take a redraw's passing caret.
    const [start, end] = this.#selection
    return ComposerSuggestions.drawn({
      offer: this.#offer,
      draft: value,
      caretAtEnd: start === end && end === value.length,
      composing: this.#composing,
      menuOpen: this.getAttribute('aria-expanded') === 'true',
    })
  }

  #drawSuggestion() {
    const offer = this.#suggestionDrawn() ? this.#offer : null
    this.toggleAttribute('data-suggestion', false)
    this.toggleAttribute('data-suggestion-after', false)
    if (offer === null) return
    this.setAttribute(offer.offers === 'empty' ? 'data-suggestion' : 'data-suggestion-after', offer.text)
  }

  /**
   * Tab or → takes the drawn offer as typing (one Undo step), Ctrl/Cmd+→ one word of it, Escape leaves it; every other key
   * is the field's.
   */
  #suggestionKey(event: KeyboardEvent): boolean {
    const press = {
      key: event.key,
      shift: event.shiftKey,
      alt: event.altKey,
      ctrl: event.ctrlKey,
      meta: event.metaKey,
      // oxlint-disable-next-line typescript/no-deprecated -- 229 is how some IMEs still say they compose
      composing: event.isComposing || this.#composing || event.keyCode === 229,
    }
    const offer = this.#offer
    const action = this.recalling || offer === null ? null : ComposerSuggestions.keyAction(press, this.#suggestionDrawn())
    if (action === null || offer === null) return false
    event.preventDefault()
    event.stopImmediatePropagation()
    if (action === 'dismiss') {
      this.dispatchEvent(new CustomEvent(ComposerEditor.dismissedSuggestion, { detail: { key: ComposerSuggestions.keyOf(offer) } }))
      return true
    }
    const value = this.value
    const end = value.length
    this.setSelectionRange(end, end)
    this.#before = [end, end]
    const taken = action === 'word' ? ComposerSuggestions.acceptWord(value, offer) : ComposerSuggestions.accept(value, offer)
    this.#insert(taken.slice(end))
    return true
  }

  /**
   * Sends went through: the field gives up the drafts it still holds of them and keeps the words typed after, with their
   * caret and Undo history. Set before `value`, which then finds the field as it wants it.
   */
  set sentDrafts(sent: SentDrafts) {
    const front = inFront(sent, this.#gone).join('')
    const gone = sent.count !== this.#gone
    this.#gone = sent.count
    if (gone) this.dispatchEvent(new CustomEvent(composerSent))
    const value = this.value
    if (front !== '' && value !== front && value.startsWith(front)) this.#dropSent(front, value.slice(front.length))
  }

  #dropSent(sent: string, next: string) {
    const after = (at: number) => Math.max(0, at - sent.length)
    const [start, end] = this.#readSelection()
    this.#render(next, nothingKept, start === end ? after(end) : next.length)
    this.#undo = this.#undo
      .filter(state => state.value.startsWith(sent))
      .map(state => ({ value: state.value.slice(sent.length), selection: [after(state.selection[0]), after(state.selection[1])] }))
    // The last letters before the send and the first ones after it are one word to the history: Undo stops between them.
    if (this.#undo[0]?.value !== '') this.#undo.unshift({ value: '', selection: [0, 0] })
    this.#redo = []
    this.#current = { value: next, selection: [after(start), after(end)] }
    this.setSelectionRange(after(start), after(end))
  }

  /**
   * The page changed the draft for the person (the tray's × took a picture and its name out, a pasted picture's name came
   * in): one Undo step each, so Cmd+Z takes back that change alone (owner 2026-12-19). Set before `value`, which then finds the field as it wants it. A field that
   * holds another draft (just mounted, or typed into since) leaves it to `value`.
   */
  set draftEdits(edits: ReadonlyArray<typeof DraftEdit.Type> | null) {
    for (const edit of edits ?? []) if (edit.from === this.value && edit.value !== edit.from) this.#take(edit)
  }

  /**
   * The ×'s press took the focus to a button that is gone now, so with a mouse the field takes it back, or Cmd+Z would
   * reach nothing; a finger's press must not open the keyboard. A name that comes in (`at`) never moves the focus: the
   * person may be elsewhere by the time the picture is read.
   */
  #take(edit: typeof DraftEdit.Type) {
    const kept = commonEnd(edit.from, edit.value)
    const by = edit.value.length - edit.from.length
    const moved = (at: number) => {
      if (edit.at === undefined) return edit.from.length - at <= kept ? at + by : Math.min(at, edit.value.length)
      return at < edit.at.start ? at : at > edit.at.end ? at + by : edit.at.caret
    }
    const [start, end] = this.#readSelection()
    this.#remember({ value: edit.from, selection: [start, end] })
    this.#redo = []
    this.#typingWord = false
    this.#before = null
    this.#current = { value: edit.value, selection: [moved(start), moved(end)] }
    this.#render(edit.value)
    this.setSelectionRange(moved(start), moved(end))
    if (edit.at !== undefined) return
    const focused = globalThis.document.activeElement
    const free = focused === null || focused === globalThis.document.body || focused.matches('[data-part="tray-remove"]')
    if (free && globalThis.matchMedia('(hover: hover) and (pointer: fine)').matches) this.focus({ preventScroll: true })
  }

  /**
   * An input method composition is open: the field's text is the input method's word in progress. A binder asks this
   * rather than counting events, since the editor hears every composition from its first event, even one that began
   * before the binder listened (multiplayer M76).
   */
  get composing(): boolean {
    return this.#composing
  }

  /** Puts a draft in the field with the caret at `caret`: a token that ends there is still being typed, not yet drawn. */
  placeDraft(draft: { readonly value: string; readonly caret: number }) {
    this.#render(draft.value, nothingKept, draft.caret)
    this.setSelectionRange(draft.caret, draft.caret)
  }

  get selectionStart(): number {
    return this.#readSelection()[0]
  }

  get selectionEnd(): number {
    return this.#readSelection()[1]
  }

  get selectionDirection(): 'forward' | 'backward' | 'none' {
    return 'none'
  }

  get readOnly(): boolean {
    return this.contentEditable === 'false'
  }

  set readOnly(locked: boolean) {
    this.#editable(!locked)
  }

  /** Selects `[start, end)` of the draft; an end inside a reference moves to its nearer edge. */
  setSelectionRange(start: number, end: number, _direction?: 'forward' | 'backward' | 'none') {
    this.#selection = [start, end]
    if (!this.#focused()) return
    const anchor = this.#pointAt(start)
    const focus = this.#pointAt(end)
    globalThis.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset)
  }

  /** A paint range in draft offsets, independent of the person's selection and the width of mention chips. */
  draftRange(start: number, end: number): Range {
    const from = this.#pointAt(start)
    const to = this.#pointAt(end)
    const range = this.ownerDocument.createRange()
    range.setStart(from.node, from.offset)
    range.setEnd(to.node, to.offset)
    return range
  }

  set draftCaret(caret: typeof DraftCaret.Type | null) {
    if (caret !== null && caret.value === this.value) this.setSelectionRange(caret.offset, caret.offset)
  }

  set imageTokens(tokens: ReadonlyArray<string>) {
    if (tokens.length === this.#images.length && tokens.every((token, index) => token === this.#images[index])) return
    this.#images = tokens
    this.redraw()
  }

  /** How tokens read: set by the `@` completion's chunk once it loads, and again whenever what they say changes. */
  set references(renderer: ReferenceRenderer | null) {
    this.#references = renderer
    this.redraw()
  }

  /** Draws the references again (a label arrived), keeping the draft and its selection. */
  redraw() {
    if (this.#composing) return
    const value = this.value
    const [start, end] = this.#readSelection()
    this.#render(value, new Set(this.#drawn()), start === end ? end : value.length)
    if (this.#focused()) this.setSelectionRange(start, end)
  }

  /** Where the caret would be drawn at `index` of the draft: what the other people's carets are placed by. */
  caretRect(index: number): DOMRect {
    const point = this.#pointAt(index)
    const range = document.createRange()
    range.setStart(point.node, point.offset)
    range.collapse(true)
    const rect = range.getBoundingClientRect()
    if (rect.height > 0) return rect
    // An empty line or an empty field has no box to measure: a zero-width marker stands in for the caret.
    const marker = document.createElement('span')
    marker.textContent = '\u200b'
    range.insertNode(marker)
    const measured = marker.getBoundingClientRect()
    const parent = marker.parentNode
    marker.remove()
    parent?.normalize()
    return measured
  }

  #editable(on: boolean) {
    if (!on) {
      this.contentEditable = 'false'
      return
    }
    try {
      this.contentEditable = 'plaintext-only'
    } catch {
      // A browser with no plain-text editing: rich editing, with the paste and the line breaks taken over below.
      this.contentEditable = 'true'
    }
  }

  #focused(): boolean {
    return globalThis.document.activeElement === this
  }

  #markEmpty() {
    this.dataset.empty = this.value === '' ? 'true' : 'false'
    this.#drawSuggestion()
  }

  #faces(value: string, kept: ReadonlySet<string>, typingAt: number): ReadonlyArray<ReferenceFace> {
    const mentions =
      this.#references === null
        ? []
        : tokenSpans({ value, kept, typingAt }).flatMap(span => {
            const face = this.#references?.(span)
            return face === null || face === undefined ? [] : [{ start: span.start, end: span.end, face }]
          })
    const images =
      this.#images.length === 0
        ? []
        : [...value.matchAll(ImageDraft.pattern)].flatMap(match => {
            const token = match[0]
            if (!this.#images.includes(token)) return []
            const face = document.createElement('span')
            face.dataset.imageReference = token
            face.textContent = `@ Image ${token.slice('@Image'.length)}`
            face.addEventListener('click', () => this.#openImage(token))
            return [{ start: match.index, end: match.index + token.length, face }]
          })
    return [...mentions, ...images].sort((a, b) => a.start - b.start)
  }

  #openImage(imageRef: string) {
    this.dispatchEvent(new CustomEvent(ComposerEditor.openedImage, { detail: { imageRef } }))
  }

  /** Rebuilds the DOM for `value`: its text and each available reference. */
  #render(value: string, kept: ReadonlySet<string> = nothingKept, typingAt = value.length) {
    // A redraw (a label arrived) keeps the picked reference picked: the node that stands at its offset takes it over.
    const pickedAt = this.#picked?.isConnected === true ? this.#spanOf(this.#picked)[0] : -1
    this.#picked = null
    const faces = this.#faces(value, kept, typingAt)
    if (value.length < blocksFrom) this.replaceChildren(...this.#drawing({ value, faces, from: 0, to: value.length, pickedAt }))
    else this.#renderBlocks(value, faces, pickedAt)
    this.#markEmpty()
  }

  /** Draws a long draft, keeping the blocks at its start and its end that already say what they should. */
  #renderBlocks(value: string, faces: ReadonlyArray<ReferenceFace>, pickedAt: number) {
    const drawn = [...this.childNodes]
    const fits = (node: Node, from: number, text: string, tail: boolean) => {
      const to = from + text.length
      const last = to === value.length
      return (
        isBlock(node) &&
        text !== '' &&
        (last || text.endsWith('\n')) &&
        tail === (last && text.endsWith('\n')) &&
        !faces.some(face => face.start >= from && face.start < to)
      )
    }
    let from = 0
    let before = 0
    for (; before < drawn.length; before++) {
      const node = drawn[before]
      const block = node === undefined ? null : plainBlock(node)
      if (node === undefined || block === null || !value.startsWith(block.text, from) || !fits(node, from, block.text, block.tail)) break
      from += block.text.length
    }
    let to = value.length
    let after = drawn.length
    for (; after > before; after--) {
      const node = drawn[after - 1]
      const block = node === undefined ? null : plainBlock(node)
      if (node === undefined || block === null) break
      const start = to - block.text.length
      if (start < from || !value.startsWith(block.text, start) || !fits(node, start, block.text, block.tail)) break
      to = start
    }
    // A block starts a line: one whose line now begins before it is drawn again with that beginning.
    while (after < drawn.length && to > from && value[to - 1] !== '\n') {
      to += textOf(drawn[after] ?? this).length
      after++
    }
    const blocks: Array<Node> = []
    while (from < to) {
      const lineEnd = from + blockLength >= to ? -1 : value.indexOf('\n', from + blockLength)
      const end = lineEnd === -1 || lineEnd >= to ? to : lineEnd + 1
      const block = document.createElement('div')
      block.dataset.block = ''
      block.append(...this.#drawing({ value, faces, from, to: end, pickedAt }))
      blocks.push(block)
      from = end
    }
    const next = drawn[after] ?? null
    for (const node of drawn.slice(before, after)) node.remove()
    for (const block of blocks) this.insertBefore(block, next)
  }

  /** The nodes that draw `[from, to)` of the draft: its text, each available reference, and the draft's empty last line. */
  #drawing(input: {
    readonly value: string
    readonly faces: ReadonlyArray<ReferenceFace>
    readonly from: number
    readonly to: number
    readonly pickedAt: number
  }): ReadonlyArray<Node> {
    const { value, to } = input
    const nodes: Array<Node> = []
    let at = input.from
    for (const span of input.faces) {
      if (span.start < at || span.start >= to) continue
      if (span.start > at) nodes.push(document.createTextNode(value.slice(at, span.start)))
      if (span.start === 0 || value[span.start - 1] === '\n') nodes.push(document.createTextNode(caretStop))
      const reference = document.createElement('span')
      reference.contentEditable = 'false'
      reference.dataset.token = value.slice(span.start, span.end)
      if (span.start === input.pickedAt) {
        reference.dataset.picked = ''
        this.#picked = reference
      }
      reference.append(span.face)
      nodes.push(reference)
      at = span.end
    }
    if (at < to) nodes.push(document.createTextNode(value.slice(at, to)))
    if (to === value.length && (value.endsWith('\n') || value === '')) {
      const tail = document.createElement('br')
      tail.dataset.tail = ''
      nodes.push(tail)
    }
    return nodes
  }

  /** What the field holds, in order: its texts, references and line breaks, through the blocks of a long draft. */
  #drawnNodes(): ReadonlyArray<Node> {
    return [...this.childNodes].flatMap(child => (isBlock(child) ? [...child.childNodes] : [child]))
  }

  /**
   * The references the DOM holds, as `offset:token`: what the browser left after an edit. A reference it deleted whole
   * is simply gone.
   */
  #drawn(): ReadonlyArray<string> {
    const drawn: Array<string> = []
    let at = 0
    for (const child of this.#drawnNodes()) {
      const text = textOf(child)
      if (isReference(child)) drawn.push(`${at}:${text}`)
      at += text.length
    }
    return drawn
  }

  /** The tokens `value` would draw as references now, in the form `#drawn` reads. */
  #wanted(value: string): string {
    const [start, end] = this.#readSelection()
    return this.#faces(value, new Set(this.#drawn()), start === end ? end : value.length)
      .map(span => `${span.start}:${value.slice(span.start, span.end)}`)
      .join(' ')
  }

  /** The draft offset a DOM point stands at. */
  #offsetOf(node: Node, offset: number): number {
    if (node === this) {
      let text = ''
      for (const child of [...this.childNodes].slice(0, offset)) text += textOf(child)
      return text.length
    }
    let total = 0
    const walk = (parent: Node): boolean => {
      for (const child of parent.childNodes) {
        if (child === node && isBlock(child)) {
          for (const inner of [...child.childNodes].slice(0, offset)) total += textOf(inner).length
          return true
        }
        if (child === node) {
          total += child.nodeType === Node.TEXT_NODE ? draftLength(child.textContent ?? '', offset) : textOf(child).length * (offset > 0 ? 1 : 0)
          return true
        }
        if (child.contains(node)) {
          // Inside a reference: the caret is at its nearer edge, which is its end once past its first character.
          if (isReference(child)) {
            total += textOf(child).length
            return true
          }
          if (!isBlock(child) && (child instanceof HTMLDivElement || child instanceof HTMLParagraphElement)) total += 1
          if (walk(child)) return true
          continue
        }
        total += textOf(child).length
      }
      return false
    }
    walk(this)
    return total
  }

  /** The DOM point at a draft offset: inside a text node, or beside a reference (never inside one). */
  #pointAt(index: number, within: Node = this): DomPoint {
    let left = Math.max(0, index)
    const children = [...within.childNodes]
    for (const [position, child] of children.entries()) {
      const length = textOf(child).length
      // The end of a block is the start of the next one: the caret goes on the line it would type on.
      if (isBlock(child) && (left < length || position === children.length - 1)) return this.#pointAt(left, child)
      // The end of a line's text and the caret stop on the next line are one draft offset: the caret goes on the new line.
      const stopFollows = left === length && children[position + 1]?.textContent === caretStop
      if (child.nodeType === Node.TEXT_NODE && left <= length && !stopFollows) return { node: child, offset: domOffset(child.textContent ?? '', left) }
      if (isReference(child) && left < length) return { node: within, offset: left * 2 < length ? position : position + 1 }
      if (isTail(child)) return { node: within, offset: position }
      left -= length
    }
    return { node: within, offset: children.length }
  }

  #readSelection(): readonly [number, number] {
    const selection = globalThis.getSelection()
    if (selection === null || selection.rangeCount === 0 || !this.#focused()) return this.#selection
    const anchor = selection.anchorNode
    const focus = selection.focusNode
    if (anchor === null || focus === null || !this.contains(anchor) || !this.contains(focus)) return this.#selection
    const a = this.#offsetOf(anchor, selection.anchorOffset)
    const b = this.#offsetOf(focus, selection.focusOffset)
    this.#selection = a <= b ? [a, b] : [b, a]
    return this.#selection
  }

  readonly #onPress = () => {
    this.#release()
    this.#pressed = true
    globalThis.addEventListener('pointerup', () => (this.#pressed = false), { once: true })
  }

  /** Focus from a key or a script finds the selection where it was left, as a textarea's does; a press places its own. */
  readonly #onFocus = () => {
    if (this.#pressed) return
    const [start, end] = this.#selection
    this.setSelectionRange(start, end)
  }

  /** A token left behind as the caret moves on is no longer being typed: it is drawn as a reference then. */
  readonly #onSelection = () => {
    if (!this.#focused()) return
    this.#readSelection()
    this.#drawSuggestion()
    if (this.#composing) return
    if (this.#wanted(this.value) !== this.#drawn().join(' ')) this.redraw()
  }

  readonly #onBlur = () => this.#release()

  /** Where `reference` starts and ends in the draft. */
  #spanOf(reference: HTMLElement): readonly [number, number] {
    const parent = reference.parentNode ?? this
    const start = this.#offsetOf(parent, [...parent.childNodes].indexOf(reference))
    return [start, start + textOf(reference).length]
  }

  /** The reference the collapsed caret touches on one side, if any. */
  #referenceBeside(side: 'after' | 'before'): HTMLElement | null {
    const [start, end] = this.#readSelection()
    if (start !== end) return null
    let at = 0
    for (const child of this.#drawnNodes()) {
      const length = textOf(child).length
      if (isReference(child) && (side === 'after' ? at === start : at + length === start)) return child
      at += length
    }
    return null
  }

  #pick(reference: HTMLElement) {
    this.#picked = reference
    reference.dataset.picked = ''
    const parent = reference.parentNode ?? this
    const index = [...parent.childNodes].indexOf(reference)
    globalThis.getSelection()?.setBaseAndExtent(parent, index, parent, index + 1)
    this.#selection = this.#spanOf(reference)
  }

  /** Lets go of the picked reference; with a side, the caret goes back to the text there. */
  #release(side?: 'after' | 'before') {
    const picked = this.#picked
    if (picked === null) return
    this.#picked = null
    delete picked.dataset.picked
    if (side === undefined || !picked.isConnected) return
    const [start, end] = this.#spanOf(picked)
    const at = side === 'after' ? end : start
    this.setSelectionRange(at, at)
  }

  readonly #onKey = (event: KeyboardEvent) => {
    if (event.target !== this) return
    const step = historyKey(event)
    if (step !== null) {
      event.preventDefault()
      event.stopImmediatePropagation()
      this.#step(step)
      return
    }
    // The picture viewer is open over the field, which may still hold the focus: these keys are the viewer's.
    if (globalThis.document.querySelector('[data-part="image-gallery"]') !== null) return
    const picked = this.#picked
    if (picked === null) {
      if (this.#suggestionKey(event)) return
      const step = this.#recallStep(event)
      if (step !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
        this.dispatchEvent(new CustomEvent(ComposerEditor.recalled, { detail: { step } }))
        return
      }
      const list = this.#listEdit(event)
      if (list !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
        // This edit bypasses beforeinput. Undo needs the caret before we select the marker or split the line.
        this.#before = this.#readSelection()
        this.setSelectionRange(list.start, list.end)
        this.#insert(list.text)
        return
      }
      if (!plainKey(event) || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      const reference = this.#referenceBeside(event.key === 'ArrowRight' ? 'after' : 'before')
      if (reference === null) return
      event.preventDefault()
      event.stopImmediatePropagation()
      this.#pick(reference)
      return
    }
    const chip = picked.firstElementChild ?? picked
    if (plainKey(event) && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      event.stopImmediatePropagation()
      chip.dispatchEvent(new CustomEvent(mentionClose, { bubbles: true }))
      this.#release(event.key === 'ArrowRight' ? 'after' : 'before')
      return
    }
    if (plainKey(event) && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const imageRef = chip.getAttribute('data-image-reference')
      if (imageRef === null) chip.dispatchEvent(new CustomEvent(mentionOpen, { bubbles: true }))
      else this.#openImage(imageRef)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      chip.dispatchEvent(new CustomEvent(mentionClose, { bubbles: true }))
      this.#release('after')
    }
  }

  /** The recall step a key asks for: a multi-line draft keeps ↑ and ↓ for its own lines until the caret reaches its edge. */
  #recallStep(event: KeyboardEvent): 'older' | 'newer' | 'leave' | null {
    if (!plainKey(event)) return null
    if (event.key === 'Escape') return this.recalling ? 'leave' : null
    const [start, end] = this.#readSelection()
    if (start !== end) return null
    const value = this.value
    if (event.key === 'ArrowUp' && (value.trim() === '' || (this.recalling && !value.slice(0, start).includes('\n')))) return 'older'
    if (event.key === 'ArrowDown' && this.recalling && !value.slice(end).includes('\n')) return 'newer'
    return null
  }

  /**
   * Shift+Enter inside a Markdown list item continues or ends the list (`markdown-lists.ts`) instead of a bare line
   * break; plain Enter always reaches the Send binding, as in dshfiles' composer (owner 2026-12-11: Enter on a `- ` line
   * added a bullet instead of sending). Not while a recalled message waits to be sent again, nor while the `@` or `/`
   * list is open.
   */
  #listEdit(event: KeyboardEvent): ListEdit | null {
    const shiftEnter = event.key === 'Enter' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing
    if (!shiftEnter || this.#composing || this.recalling || this.getAttribute('aria-expanded') === 'true') return null
    const [start, end] = this.#readSelection()
    return MarkdownLists.enter({ value: this.value, start, end })
  }

  /** A line break is a `\n` in the draft wherever the browser would put a `<div>` or a `<br>`. */
  readonly #onBeforeInput = (event: InputEvent) => {
    if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
      event.preventDefault()
      this.#step(event.inputType === 'historyUndo' ? 'undo' : 'redo')
      return
    }
    this.#before ??= this.#readSelection()
    if (this.#atCaretStop(event)) return
    const joined = this.#joinedBy(event.inputType)
    if (joined !== null) {
      event.preventDefault()
      this.#pick(joined)
      return
    }
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') {
      this.#acrossBlocks(event)
      return
    }
    event.preventDefault()
    this.#insert('\n')
  }

  /** Whether `node` is one of the draft's own nodes, not one inside a reference. */
  #holds(node: Node): boolean {
    const parent = node.parentNode
    return parent === this || (parent !== null && parent.parentNode === this && isBlock(parent))
  }

  /**
   * An edit of a long draft that reaches past one block, or takes the line break a block ends with: the browser would join
   * the two blocks its own way, so the editor makes the edit in the draft and draws what changed.
   */
  #acrossBlocks(event: InputEvent): boolean {
    const deletes = event.inputType.startsWith('delete')
    if (this.#composing || event.isComposing || (!deletes && !event.inputType.startsWith('insert')) || ![...this.childNodes].some(isBlock)) return false
    const range = event.getTargetRanges()[0]
    const selected = this.#readSelection()
    const inside = range !== undefined && this.contains(range.startContainer) && this.contains(range.endContainer)
    let start = inside ? this.#offsetOf(range.startContainer, range.startOffset) : selected[0]
    let end = inside ? this.#offsetOf(range.endContainer, range.endOffset) : selected[1]
    const value = this.value
    // Either side of the line break between two blocks can be one draft offset: a deletion there takes that line break.
    if (deletes && start === end && selected[0] === selected[1]) {
      if (event.inputType.endsWith('Backward')) start = Math.max(0, start - 1)
      else if (event.inputType.endsWith('Forward')) end = Math.min(value.length, end + 1)
      if (value.slice(start, end) !== '\n') return false
    }
    if (start === end) return false
    let from = 0
    for (const child of this.childNodes) {
      const to = from + textOf(child).length
      if (start >= from && start < to && (end < to || (end === to && to === value.length))) return false
      from = to
    }
    event.preventDefault()
    const text = deletes ? '' : (event.data ?? event.dataTransfer?.getData('text/plain') ?? '').replaceAll('\r\n', '\n')
    const caret = start + text.length
    this.#render(`${value.slice(0, start)}${text}${value.slice(end)}`, nothingKept, caret)
    this.setSelectionRange(caret, caret)
    this.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: event.inputType, data: event.data }))
    this.#revealCaret(caret)
    return true
  }

  /**
   * A deletion with the caret on a line's caret stop: the browser would delete the invisible stop and nothing else, so
   * Backspace joins the line with the one above and Delete picks the reference after it, as everywhere else.
   */
  #atCaretStop(event: InputEvent): boolean {
    const backward = event.inputType === 'deleteContentBackward'
    if (!backward && event.inputType !== 'deleteContentForward') return false
    const selection = globalThis.getSelection()
    const node = selection?.anchorNode
    if (selection === null || node === null || node === undefined || !selection.isCollapsed || node.textContent !== caretStop || !this.#holds(node))
      return false
    event.preventDefault()
    if (!backward) {
      const reference = node.nextSibling
      if (reference !== null && isReference(reference)) this.#pick(reference)
      return true
    }
    const [start] = this.#readSelection()
    if (start === 0) return true
    const value = this.value
    // A word ending the line above would merge with the token into no reference at all: a space keeps them apart.
    const gap = start > 1 && !/\s/u.test(value.charAt(start - 2)) ? ' ' : ''
    this.#render(`${value.slice(0, start - 1)}${gap}${value.slice(start)}`)
    this.setSelectionRange(start - 1 + gap.length, start - 1 + gap.length)
    this.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    return true
  }

  /**
   * The reference a one-character deletion would join to the word beside it, by deleting the space between them: that
   * key picks the reference instead, and the next one deletes it whole, as a chip goes in Slack and GitHub.
   */
  #joinedBy(inputType: string): HTMLElement | null {
    const backward = inputType === 'deleteContentBackward'
    if (!backward && inputType !== 'deleteContentForward') return null
    const [start, end] = this.#readSelection()
    if (start !== end) return null
    const value = this.value
    const gap = backward ? start - 1 : start
    if (!/^\s$/u.test(value.charAt(gap))) return null
    const joined = `${value.slice(0, gap)}${value.slice(gap + 1)}`
    let at = 0
    for (const child of this.#drawnNodes()) {
      const token = textOf(child)
      if (isReference(child) && (backward ? at + token.length === gap : at === gap + 1)) return standsAt(joined, backward ? at : gap, token) ? null : child
      at += token.length
    }
    return null
  }

  /**
   * Keeps each drawn reference one token after the browser's edit: text typed against it gets a space between, so the
   * chip never turns back into the text `@Image1x`, which reads as no image at all. True when it changed the draft.
   */
  #keepApart(): boolean {
    let value = this.value
    let [start, end] = this.#readSelection()
    const drawn = this.#drawn().map(entry => {
      const colon = entry.indexOf(':')
      return { at: Number(entry.slice(0, colon)), token: entry.slice(colon + 1) }
    })
    let changed = false
    // Right to left, so a space added after one reference never moves the ones before it.
    for (const [index, reference] of [...drawn.entries()].reverse()) {
      const sides = apart(value, reference.at, reference.token)
      if (sides === null) continue
      changed = true
      const shift = (at: number, gap: number) => (at > gap ? at + 1 : at)
      if (sides.right) {
        const gap = reference.at + reference.token.length
        value = `${value.slice(0, gap)} ${value.slice(gap)}`
        start = shift(start, gap)
        end = shift(end, gap)
        for (const later of drawn.slice(index + 1)) later.at += 1
      }
      if (sides.left) {
        const gap = reference.at
        value = `${value.slice(0, gap)} ${value.slice(gap)}`
        // The caret stays after what was typed, so the next key goes on with that word.
        start = shift(start, gap)
        end = shift(end, gap)
        for (const moved of drawn.slice(index)) moved.at += 1
      }
    }
    if (!changed) return false
    this.#render(value, new Set(drawn.map(reference => `${reference.at}:${reference.token}`)))
    this.setSelectionRange(start, end)
    return true
  }

  readonly #onPaste = (event: ClipboardEvent) => {
    // A message copied from this app carries its words apart from its quotes and file references: the attachments and the
    // annotations come back on their own (`Attachments.pasted`, the annotations' chip), so the draft takes the words only.
    const copied = CopiedMessages.of(event.clipboardData)
    const text = copied === null ? (event.clipboardData?.getData('text/plain') ?? '') : copied.text
    event.preventDefault()
    // The composer's paste listener attaches a large paste as a text file instead (`Attachments.pasted`).
    const attached =
      copied === null && (event.clipboardData?.files.length ?? 0) === 0 && Attachments.isLargePaste(text) && this.closest('[data-part="composer"]') !== null
    if (text !== '' && !attached) this.#insert(text.replaceAll('\r\n', '\n'))
  }

  /**
   * Inserts text at the selection as typing does: the browser's own insertion, with its caret and its one
   * `input` event, so every listener reads the draft it made. A line break, which browsers insert as markup of their
   * own, and a browser with no `insertText`, get the draft rebuilt and an `input` event of ours. So does the deletion of
   * a selection (no text): Chromium removes a line's list marker and leaves the caret at the end of the line above.
   */
  #insert(text: string) {
    const [start, end] = this.#readSelection()
    const before = this.value
    // A selection may reach past a block of a long draft, which the browser must not join (`#acrossBlocks`).
    const native = start === end || ![...this.childNodes].some(isBlock)
    // oxlint-disable-next-line typescript/no-deprecated -- the one editing call that inserts as typing does
    const inserted = native && text !== '' && !text.includes('\n') && globalThis.document.execCommand?.('insertText', false, text)
    if (!inserted || this.value === before) {
      const next = `${before.slice(0, start)}${text}${before.slice(end)}`
      this.#render(next)
      this.setSelectionRange(start + text.length, start + text.length)
      this.dispatchEvent(
        new InputEvent('input', text === '' ? { bubbles: true, inputType: 'deleteContent' } : { bubbles: true, inputType: 'insertText', data: text }),
      )
      this.#revealCaret(start + text.length)
    }
  }

  /** A rebuilt draft gets no scroll from the browser, so the field scrolls itself until the caret at `index` shows. */
  #revealCaret(index: number) {
    if (this.scrollHeight <= this.clientHeight) return
    const caret = this.caretRect(index)
    const box = this.getBoundingClientRect()
    if (caret.bottom > box.bottom) this.scrollTop += caret.bottom - box.bottom
    else if (caret.top < box.top) this.scrollTop -= box.top - caret.top
  }

  readonly #onInput = (event?: Event) => {
    this.#release()
    this.#markEmpty()
    if (this.#composing) return
    this.#normalize()
    this.#record(event instanceof InputEvent ? event : null)
    this.dispatchEvent(new CustomEvent(ComposerEditor.drafted, { detail: { value: this.value, gone: this.#gone } }))
  }

  #remember(state: DraftState) {
    this.#undo.push(state)
    if (this.#undo.length > historyLimit) this.#undo.shift()
  }

  /** Records the draft an edit left as one Undo step; a letter typed right after another joins the word's step. */
  #record(event: InputEvent | null) {
    const value = this.value
    const selection = this.#readSelection()
    const before = this.#before ?? this.#current.selection
    this.#before = null
    if (value === this.#current.value) {
      this.#current = { value, selection }
      return
    }
    const word = event?.inputType === 'insertText' && event.data !== null && !/\s/u.test(event.data)
    if (!(word && this.#typingWord)) {
      this.#remember({ value: this.#current.value, selection: before })
    }
    this.#redo = []
    this.#typingWord = word
    this.#current = { value, selection }
  }

  /** Puts back the draft one step back or forward, and reports it as an `input`, as the browser's own Undo does. */
  #step(direction: 'undo' | 'redo') {
    if (this.#composing) return
    const [from, to] = direction === 'undo' ? [this.#undo, this.#redo] : [this.#redo, this.#undo]
    const state = from.pop()
    if (state === undefined) return
    to.push(this.#current)
    this.#typingWord = false
    this.#current = state
    this.#render(state.value)
    const [start, end] = state.selection
    this.setSelectionRange(start, end)
    this.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: direction === 'undo' ? 'historyUndo' : 'historyRedo' }))
    this.#revealCaret(end)
  }

  #normalize() {
    if (this.#keepApart()) return
    // The browser's edits leave stray markup in a field it treats as rich text: a draft with nothing left holds nothing.
    if (this.value === '' && this.childNodes.length > 0 && !(this.childNodes.length === 1 && isTail(this.childNodes[0] ?? this))) this.#render('')
    // A token that gained a following character, or text typed into one, changes what is drawn as a reference.
    const value = this.value
    if (this.#wanted(value) !== this.#drawn().join(' ')) this.redraw()
    else if (value.endsWith('\n') && !isTail(this.#drawnNodes().at(-1) ?? this)) this.redraw()
  }

  readonly #onCompositionStart = () => {
    this.#composing = true
    this.#drawSuggestion()
  }

  readonly #onCompositionEnd = () => {
    this.#composing = false
    this.#onInput()
  }
}

/** Defines the element once per page. */
export const defineComposerEditor = () => {
  if (globalThis.customElements !== undefined && globalThis.customElements.get(ComposerEditor.tag) === undefined)
    globalThis.customElements.define(ComposerEditor.tag, ComposerEditor)
}
