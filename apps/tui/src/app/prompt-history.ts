import type { Message } from '@notrecode/threads/contracts'
import type { Drafts, HistorySearch, HistoryWalk } from './draft-history.ts'
import { fuzzyRank } from './fuzzy.ts'
import type { Model } from './model.ts'

/**
 * The composer's prompt history: the prompts this thread sent, walked with Up on the first line and Down on the last, and
 * searched with `Ctrl+R` over the same fuzzy matcher the palette ranks with (`fuzzy.ts`).
 *
 * The history is the thread's own messages — the `messages.list` page the transcript shows, its older pages included —
 * filtered to what this person wrote and bounded to the newest `limit`, so no prompt is kept twice and nothing outlives
 * the thread. A message another participant sent is never a prompt: this terminal recalls what its person typed.
 *
 * A walk and a search are presentation state (`draft-history.ts`), never a store: a walk keeps the unsent draft it started
 * from and gives it back, a search never edits the composer until Enter, and typing in the composer ends both.
 */

/** How many of the newest prompts the history holds: enough for a session, small enough to walk without a read. */
const limit = 200

/** How much of a match the status line shows: the rest of a long prompt still arrives in the composer on Enter. */
const shown = 60

const textOf = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/**
 * The prompts this thread sent, newest first: the open thread's own messages, by this person, that carry text. `me` is the
 * local participant the connection named at `Connected`, so a paired participant's messages stay out of the walk.
 */
const prompts = (model: Model): ReadonlyArray<string> =>
  model.messages
    .filter(message => message.thread === model.selected && message.author.id === model.me && message.author.kind === 'human')
    .slice(-limit)
    .flatMap(message => {
      const text = textOf(message)
      return text === '' ? [] : [text]
    })
    .reverse()

/** The walk running in this thread, or `undefined`: a walk the thread it started in no longer holds has ended. */
const walkOf = (model: Model): HistoryWalk | undefined => {
  const walk = model.drafts.walk
  return walk === undefined || walk.thread !== model.selected ? undefined : walk
}

const walking = (model: Model): boolean => walkOf(model) !== undefined
const searching = (model: Model): boolean => model.drafts.search !== undefined

const draftsWith = (model: Model, walk: HistoryWalk | undefined, search: HistorySearch | undefined): Drafts => ({
  slots: model.drafts.slots,
  walk,
  search,
})

/**
 * The model showing one prompt, with the walk (or the search) it came from. The composer's own pastes stay with the draft:
 * a recalled prompt is plain text, and the draft that held a marker gets it back unchanged.
 */
const showing = (model: Model, prompt: string, walk: HistoryWalk | undefined, search: HistorySearch | undefined): Model => ({
  ...model,
  composer: { text: prompt, caret: prompt.length },
  pastes: [],
  drafts: draftsWith(model, walk, search),
})

/**
 * Whether the caret is on the composer's first (or last) line: the edit boundary where Up (or Down) walks the history. Off
 * it, the arrows move the caret through the lines, of a draft or of a recalled prompt alike (Claude Code's recall; Codex
 * keeps the arrows for the caret away from a boundary too).
 */
const onFirstLine = (model: Model): boolean => !model.composer.text.slice(0, model.composer.caret).includes('\n')
const onLastLine = (model: Model): boolean => !model.composer.text.slice(model.composer.caret).includes('\n')

/** The draft the composer holds now, as a walk keeps it. */
const draftNow = (model: Model) => ({ text: model.composer.text, caret: model.composer.caret, pastes: model.pastes })

/** The model with the draft a walk started from back in the composer, and no walk. */
const rewind = (model: Model, walk: HistoryWalk): Model => ({
  ...model,
  composer: { text: walk.draft.text, caret: Math.min(walk.draft.caret, walk.draft.text.length) },
  pastes: walk.draft.pastes,
  drafts: draftsWith(model, undefined, undefined),
})

/**
 * One prompt back. `undefined` when the key belongs to the caret instead — the caret is below the first line — and the
 * model unchanged at the oldest prompt, which is where the walk ends.
 */
const previous = (model: Model): Model | undefined => {
  const sent = prompts(model)
  if (sent.length === 0 || !onFirstLine(model)) return undefined
  const walk = walkOf(model)
  if (walk === undefined) {
    const newest = sent[0]
    return newest === undefined ? undefined : showing(model, newest, { thread: model.selected, index: 0, draft: draftNow(model) }, undefined)
  }
  const back = sent[walk.index + 1]
  return back === undefined ? model : showing(model, back, { ...walk, index: walk.index + 1 }, undefined)
}

/**
 * One prompt forward, and past the newest one the unsent draft the walk started from. `undefined` while no walk runs or
 * the caret is above the last line: then Down moves the caret, as it always did.
 */
const next = (model: Model): Model | undefined => {
  const walk = walkOf(model)
  if (walk === undefined || !onLastLine(model)) return undefined
  if (walk.index === 0) return rewind(model, walk)
  const forward = prompts(model)[walk.index - 1]
  return forward === undefined ? model : showing(model, forward, { ...walk, index: walk.index - 1 }, undefined)
}

/** Esc during a walk: the exact draft it started from, caret and pastes included. `undefined` when no walk runs. */
const abandon = (model: Model): Model | undefined => {
  const walk = walkOf(model)
  return walk === undefined ? undefined : rewind(model, walk)
}

/** What the status line shows while the search is open: the query, which match of how many, and the match. */
const noticeOf = (query: string, matches: ReadonlyArray<string>, index: number): string => {
  if (matches.length === 0) return `history ${query} — no message matches: backspace, or esc keeps the draft`
  const first = (matches[Math.max(0, index)] ?? '').split('\n')[0] ?? ''
  const clip = first.length > shown ? `${first.slice(0, shown - 1)}…` : first
  return `history ${query}▏ ${Math.min(index, matches.length - 1) + 1}/${matches.length}: ${clip}`
}

const matches = (model: Model, query: string): ReadonlyArray<string> => fuzzyRank(prompts(model), query, prompt => prompt)

/** The search open on a query, the first match picked, and the status line saying what it found. */
const withQuery = (model: Model, query: string): Model => {
  const found = matches(model, query)
  return { ...model, notice: noticeOf(query, found, 0), drafts: draftsWith(model, undefined, { query, index: 0 }) }
}

/**
 * `Ctrl+R`: the reverse search over the prompts this thread sent. A walk in progress is first rewound, so Esc and Enter
 * both come back to the person's own draft. A thread that sent nothing gets the one next step instead of an empty search.
 */
const open = (model: Model): Model => {
  const walk = walkOf(model)
  const base = walk === undefined ? model : rewind(model, walk)
  if (prompts(base).length === 0) return { ...base, notice: 'this thread has sent no message yet: send one, then ctrl+r searches them' }
  return withQuery(base, '')
}

/** Esc: the search goes away and the composer keeps the draft it never lost. */
const close = (model: Model): Model => ({ ...model, notice: '', drafts: draftsWith(model, undefined, undefined) })

/** Enter: the match the search landed on goes into the composer, still unsent, and the search closes. */
const take = (model: Model): Model => {
  const search = model.drafts.search
  if (search === undefined) return model
  const match = matches(model, search.query)[search.index]
  if (match === undefined) return { ...model, notice: `no message matches ${search.query}: esc keeps the draft`, drafts: draftsWith(model, undefined, search) }
  return { ...showing(model, match, undefined, undefined), notice: '' }
}

/** Up and Down in the search walk the matches; the ends hold rather than wrap, so a long prompt is never skipped. */
const move = (model: Model, delta: number): Model => {
  const search = model.drafts.search
  if (search === undefined) return model
  const found = matches(model, search.query)
  if (found.length === 0) return { ...model, notice: noticeOf(search.query, found, search.index) }
  const index = Math.min(found.length - 1, Math.max(0, search.index + delta))
  return { ...model, notice: noticeOf(search.query, found, index), drafts: draftsWith(model, undefined, { ...search, index }) }
}

/** A character in the query, or backspace out of it: the first match is picked again on every keystroke. */
const type = (model: Model, text: string): Model => {
  const search = model.drafts.search
  return search === undefined ? model : withQuery(model, search.query + text)
}

const backspace = (model: Model): Model => {
  const search = model.drafts.search
  return search === undefined ? model : withQuery(model, search.query.slice(0, -1))
}

/**
 * Typing in the composer ends a walk and a search: what was recalled stays as the draft it became, so a key never eats
 * what the person typed. The same object comes back when there is nothing to end, so a keystroke copies nothing.
 */
const cleared = (model: Model): Model =>
  model.drafts.walk === undefined && model.drafts.search === undefined ? model : { ...model, drafts: { slots: model.drafts.slots } }

export class PromptHistory {
  static readonly prompts = prompts
  static readonly walking = walking
  static readonly searching = searching
  static readonly previous = previous
  static readonly next = next
  static readonly abandon = abandon
  static readonly open = open
  static readonly close = close
  static readonly take = take
  static readonly move = move
  static readonly type = type
  static readonly backspace = backspace
  static readonly cleared = cleared
}
