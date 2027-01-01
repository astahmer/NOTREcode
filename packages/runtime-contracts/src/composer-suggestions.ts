import { Option, Record, Schema } from 'effect'
import { FieldPath, fieldOf } from './ui.ts'

/**
 * Text a plugin offers inside the composer itself, as data (golden rule 16): grey text the person takes with Tab or →
 * and leaves with Escape, never sent on its own. `empty` offers a whole message in the empty field, where the
 * placeholder stands (t3code's suggested next prompt); `typing` offers the words after the caret while the person types
 * (an as-you-type completion). Several plugins may offer: the client asks each `query` in order and shows the first text.
 *
 * The client reads `query` itself, with `{threadId}`, `{runId}` and `{draft}` in its input replaced by the thread's, so
 * a plugin that is off, or an answer with no text, offers nothing. Pattern borrowed from t3code's composer (MIT,
 * Copyright (c) 2026 T3 Tools Inc.): `promptSuggestionToAccept` and its Tab, → and Escape keys.
 */

const JsonObject = Schema.Record(Schema.String, Schema.Json)

export const ComposerSuggestionKind = Schema.Literals(['empty', 'typing'])
export type ComposerSuggestionKind = typeof ComposerSuggestionKind.Type

export const ComposerSuggestion = Schema.TaggedStruct('ComposerSuggestion', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  /** `empty`: a whole message for the empty field; `typing`: the words that follow the draft, shown after the caret. */
  offers: ComposerSuggestionKind,
  query: Schema.Struct({ operation: Schema.NonEmptyString, input: Schema.optionalKey(JsonObject) }),
  /** Where the text sits in the answer (default: the answer itself, a string). */
  text: Schema.optionalKey(FieldPath),
})
export type ComposerSuggestion = typeof ComposerSuggestion.Type

/**
 * One text a client offers: `source` is the declaring `plugin.id`; `for` is what it answers, the thread and its last
 * run for `empty`, the draft for `typing`. A draft or run that moved on leaves the offer unseen.
 */
export const ComposerOffer = Schema.Struct({
  source: Schema.String,
  offers: ComposerSuggestionKind,
  for: Schema.String,
  text: Schema.String,
})
export type ComposerOffer = typeof ComposerOffer.Type

/** What the composer may ask for now, and what its answer stands for; null asks nothing. */
export interface ComposerAsk {
  readonly offers: ComposerSuggestionKind
  readonly for: string
}

interface ComposerState {
  readonly threadId: string
  readonly runId: string
  readonly draft: string
  /** A turn runs: an empty field offers no next message before the turn ends. */
  readonly busy: boolean
}

const decode = Schema.decodeUnknownOption(ComposerSuggestion)

/** The composer suggestions among `ui.contributions`' entries, decoded; every other entry is left out. */
const of = (entries: ReadonlyArray<unknown>): ReadonlyArray<ComposerSuggestion> => entries.flatMap(entry => Option.toArray(decode(entry)))

/** The empty field of an idle thread asks for a message, a draft with words for what follows them. */
const ask = (state: ComposerState): ComposerAsk | null => {
  if (state.threadId === '') return null
  if (state.draft === '') return state.busy ? null : { offers: 'empty', for: `${state.threadId} ${state.runId}` }
  return state.draft.trim() === '' ? null : { offers: 'typing', for: state.draft }
}

/** A suggestion's query input with `{threadId}`, `{runId}` and `{draft}` replaced. */
const inputOf = (suggestion: ComposerSuggestion, state: ComposerState): Record.ReadonlyRecord<string, Schema.Json> => {
  const values = new Map([
    ['{threadId}', state.threadId],
    ['{runId}', state.runId],
    ['{draft}', state.draft],
  ])
  return Record.map(suggestion.query.input ?? {}, value => (typeof value === 'string' ? (values.get(value) ?? value) : value))
}

/** The text one answer offers; `''` when it holds none. A completion keeps its leading space, a message is trimmed. */
const textOf = (suggestion: ComposerSuggestion, answer: Schema.Json): string => {
  const found = suggestion.text === undefined ? answer : suggestion.text.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  if (typeof found !== 'string') return ''
  return suggestion.offers === 'empty' ? found.trim() : found.trimEnd()
}

/** What dismissing `offer` remembers: Escape hides it until the run or the draft moves on. */
// The text is part of the key: an idle composer asks with the same `for` after every turn, and Escape hides one
// prediction, not the ones later turns make.
const keyOf = (offer: ComposerOffer): string => `${offer.source} ${offer.offers} ${offer.for} ${offer.text}`

/**
 * The offer the composer shows now: it answers what the composer asks, and the person did not dismiss it. A draft that
 * grew by the offer's own first letters (typed, or one word taken) keeps the rest at once, as Supermaven and Copilot do,
 * instead of waiting for the next answer.
 */
const current = (options: { readonly offer: ComposerOffer | null; readonly ask: ComposerAsk | null; readonly dismissed: string }): ComposerOffer | null => {
  const { offer, ask: asked } = options
  if (offer === null || asked === null || offer.text === '') return null
  if (offer.offers !== asked.offers || keyOf(offer) === options.dismissed) return null
  if (offer.for === asked.for) return offer
  if (offer.offers !== 'typing' || !asked.for.startsWith(offer.for)) return null
  const typed = asked.for.slice(offer.for.length)
  const rest = offer.text.startsWith(typed) ? offer.text.slice(typed.length) : ''
  return rest === '' ? null : { ...offer, for: asked.for, text: rest }
}

/** Whether the field draws the offer: never while an IME composes or the `@` or `/` list is open; a completion only at the end. */
const drawn = (options: {
  readonly offer: ComposerOffer | null
  readonly draft: string
  readonly caretAtEnd: boolean
  readonly composing: boolean
  readonly menuOpen: boolean
}): boolean => {
  const { offer } = options
  if (offer === null || offer.text === '' || options.composing || options.menuOpen) return false
  return offer.offers === 'empty' ? options.draft === '' : options.draft === offer.for && options.caretAtEnd
}

/** The draft once the person takes `offer`: the message itself, or the draft with the completion after it. */
const accept = (draft: string, offer: ComposerOffer): string => (offer.offers === 'empty' ? offer.text : `${draft}${offer.text}`)

/** The offer's next word with the spaces before it, as VS Code's "accept next word": letters and digits, or a run of signs. */
const firstWord = (text: string): string => /^\s*(?:[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+)/u.exec(text)?.[0] ?? text

/** The draft once the person takes one word of `offer` (Ctrl/Cmd+→); the rest stays offered. */
const acceptWord = (draft: string, offer: ComposerOffer): string =>
  offer.offers === 'empty' ? firstWord(offer.text) : `${draft}${firstWord(offer.text)}`

interface KeyPress {
  readonly key: string
  readonly shift: boolean
  readonly alt: boolean
  readonly ctrl: boolean
  readonly meta: boolean
  /** An IME composes (`isComposing`, or the 229 key code some browsers send instead). */
  readonly composing: boolean
}

/**
 * What a key does to a drawn offer: Tab or → takes it, Ctrl/Cmd+→ takes one word (VS Code), Escape leaves it. Another
 * modifier, an IME or no drawn offer: nothing, and the key keeps its own meaning.
 */
const keyAction = (press: KeyPress, isDrawn: boolean): 'accept' | 'word' | 'dismiss' | null => {
  if (!isDrawn || press.composing || press.shift || press.alt) return null
  if (press.ctrl || press.meta) return press.key === 'ArrowRight' && press.ctrl !== press.meta ? 'word' : null
  if (press.key === 'Tab' || press.key === 'ArrowRight') return 'accept'
  return press.key === 'Escape' ? 'dismiss' : null
}

/** How a client reads a `ComposerSuggestion`: decode, ask, read the text, then show, take or leave it. */
export class ComposerSuggestions {
  static readonly of = of
  static readonly ask = ask
  static readonly inputOf = inputOf
  static readonly textOf = textOf
  static readonly keyOf = keyOf
  static readonly current = current
  static readonly drawn = drawn
  static readonly accept = accept
  static readonly acceptWord = acceptWord
  static readonly keyAction = keyAction
}
