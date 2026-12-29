/**
 * Recognises the words of an unsent message that name something the page already knows: a file, a thread, a part of the
 * app being built, or a style value ("24px padding"). Rules over a list of names in memory: it makes no request and calls
 * no model, so it may run on every letter.
 *
 * A wrong guess costs more than a missed one, so a word counts as a name only when it is not an ordinary word
 * (`common-words.ts`). A thread or file is asked about only when the words single one out; ambiguity gives no mark. The rules
 * were tuned on the drafts in `test/fixtures/draft-names`, and `test/draft-names.test.ts` and `test/draft-names-long.test.ts`
 * hold their precision.
 */
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { commonWordSet } from './common-words.ts'

export type ThingKind = 'part' | 'thread' | 'file'

/** Something a draft can name: `id` is the target of its reference, `label` its name as a person reads it. */
interface NamedThing {
  readonly kind: ThingKind
  readonly id: string
  readonly label: string
}

/** The names a draft is read against. A part may stand `inside` another, which offers it as a nearby choice. */
export interface DraftCatalogue {
  readonly parts: ReadonlyArray<{ readonly id: string; readonly label: string; readonly inside?: string }>
  readonly threads: ReadonlyArray<{ readonly id: string; readonly label: string }>
  /** Paths from the project's root. */
  readonly files: ReadonlyArray<string>
}

/** Words that name a thing: `options` holds the best guess first, four at most; `sure` needs no question. */
export interface ThingMark {
  readonly kind: ThingKind
  readonly start: number
  readonly end: number
  readonly options: ReadonlyArray<NamedThing>
  readonly sure: boolean
}

/** Words that set a style value: the property and one number, or one per side. */
interface ValueMark {
  readonly kind: 'value'
  readonly start: number
  readonly end: number
  readonly property: string
  readonly numbers: ReadonlyArray<number>
}

export type DraftMark = ThingMark | ValueMark

interface Token {
  readonly raw: string
  readonly word: string
  readonly start: number
  readonly end: number
}

interface Named extends NamedThing {
  readonly words: ReadonlyArray<string>
  readonly inside?: string
}

interface Hit {
  readonly thing: Named
  readonly score: number
}

interface Found {
  readonly mark: DraftMark
  readonly score: number
}

/** A run of neighbouring words; `body` leaves out the small joining ones. */
interface Run {
  readonly start: number
  readonly end: number
  readonly before: string | undefined
  readonly body: ReadonlyArray<Token>
}

const mostOptions = 4
/** What NOTREcode asks by itself in one message. A person who presses may be asked about every name. */
const mostQuestions = 2
const longestRun = 5
/** Half-typed words are looked up too, so what is kept of a long draft has an end. */
const mostKeptWords = 2000
/** A file name that more files share is no name: the question would list too many. */
const mostSharedFiles = 4

/** Words people swap for each other when they name a part. Short on purpose: each entry is a chance to be wrong. Parts only. */
const swaps: ReadonlyArray<ReadonlyArray<string>> = [
  ['panel', 'pane', 'inspector'],
  ['sidebar', 'nav', 'rail', 'panel'],
  ['dialog', 'modal', 'popup'],
  ['menu', 'dropdown', 'picker', 'chooser', 'selector', 'switcher'],
  ['button', 'btn'],
  ['box', 'field', 'bar', 'input'],
  ['row', 'line'],
  ['section', 'panel'],
  ['left', 'side'],
  ['right', 'side'],
  ['properties', 'props'],
  ['checkout', 'pay', 'buy'],
  ['postgres', 'pg'],
  ['colour', 'color'],
  ['email', 'mail'],
  ['faster', 'speedup'],
  ['table', 'grid'],
  ['card', 'tile'],
]

/** Words a part's name may hold between its words; `and` and the like stay out of every part. */
const joining = new Set(['of', 'on', 'the', 'for', 'by', 'to', 'about', 'in', 'a'])

/** One word that names a whole part, and only after "the", "our", "this" or "top". `header` is out: a table has one too. */
const oneWordParts: ReadonlyMap<string, string> = new Map([
  ['navbar', 'top bar'],
  ['topbar', 'top bar'],
])
const pointsAtPart = /^(the|our|thi|top)$/u

/** The word that names a thread. Singular only: "threads" in a plural sentence is a question of its own. */
const threadWord = /^(thread|convo|conversation|discussion)$/u
/** A word that makes "… thread" an ordinary phrase: "a new thread", "another discussion". Read among the four words before. */
const notAThread = new Set(['a', 'an', 'new', 'another', 'each', 'every', 'any', 'no', 'some', 'un', 'une', 'chaque', 'nouveau', 'nouvelle', 'autre'])
/** Words that may stand between two words of a title in a thread's name; never the word right before "thread". */
const threadJoining = new Set('of on the for by to about in a and with de du des la le les sur pour'.split(' '))
/**
 * Words that end a thread's name when the walk back meets them: an article ("keep the paused thread" names "paused" alone,
 * not "keep the paused"), and a demonstrative, so "this thread" and "those discussions" are about the thread on screen.
 */
const articles = new Set(['the', 'le', 'la', 'les', 'this', 'that', 'these', 'those'])
/** What may stand between the words of one name, and between its last word and "thread": spaces and hyphens only. */
const joinedBy = /^[ -]*$/u
/** A one-word name ending in these is a state of the thread ("the paused thread", "the pending thread"), not its title. */
const stateEnding = /(?:ed|en|ing)$/u
/** A word after "… thread" that makes it a part of the page: "the thread list", "thread panel". */
const pagePartWords = new Set('list panel view page title name row header menu id count link chip pool safety dump history search store'.split(' '))

const properties = 'padding|margin|gap|radius|corner radius|border radius|font size|text size'
const numberFirst = new RegExp(`\\b(?<numbers>\\d{1,3}(?: \\d{1,3}){0,3})\\s?(?:px|rem)?\\s+(?:of\\s+)?(?<property>${properties})\\b`, 'giu')
const propertyFirst = new RegExp(
  `\\b(?<property>${properties})\\s+(?:(?:should|must|needs to) be|to|of|at|is|=)?\\s*(?<numbers>\\d{1,3})(?:\\s?(?:px|rem))?\\b`,
  'giu',
)

/** A name nobody types by accident: a file name with a dot, or one of the three build files with no extension. */
const exactBareNames = new Set(['makefile', 'dockerfile', 'justfile'])
/** "my log file" is the person's own, not one of the project's. */
const ownFile = /^(a|an|my|your|his|her|their|some|any)$/u

/** A path or file name with all that belongs to it: `./` in front, or the dot of `.gitignore`, but no dots of an ellipsis. */
const writtenPath = /(?:(?:\.{1,2}|~)?\/)*(?:(?<!\.)\.)?[\p{L}\p{N}_][\p{L}\p{N}_./-]*[\p{L}\p{N}_]/gu

/** Code, quotes and links are the person's own exact words: never read. */
const exactWords = /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|"[^"\n]*"|https?:\/\/\S+|^>.*$/gmu

/** A piece of a draft no name reaches across: up to a comma, a line break or the end of a sentence, never inside `totals.ts`. */
const clause = /(?:[^.,;:!?\n()]|\.(?!\s|$))+/gu

/** A word without its ending, so "webhooks" and "webhook" are one word. */
const stem = (raw: string): string => {
  let word = raw.toLowerCase().replace(/['’]s$/u, '')
  if (word.length > 5 && word.endsWith('ing')) word = word.slice(0, -3)
  else if (word.length > 5 && word.endsWith('ies')) word = `${word.slice(0, -3)}y`
  else if (word.length > 4 && word.endsWith('ed')) word = word.slice(0, -2)
  else if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1)
  return word.length > 4 && word.endsWith('e') ? word.slice(0, -1) : word.replace(/(.)\1$/u, '$1')
}

/** An ordinary word: on the list as typed, or its stem is. */
const commonStems: ReadonlySet<string> = new Set([...commonWordSet].map(stem))
const isCommon = (raw: string): boolean => commonWordSet.has(raw.toLowerCase()) || commonStems.has(stem(raw))
const isCommonStem = (word: string): boolean => commonStems.has(word) || commonWordSet.has(word)
/** A rare word: not ordinary, with at least four letters. Digits and short words never make a name on their own. */
const isRare = (raw: string): boolean => !isCommon(raw) && raw.replace(/[^\p{L}]/gu, '').length >= 4
const uiStems: ReadonlySet<string> = new Set([...pagePartWords].map(stem))

const wordsOf = (text: string): ReadonlyArray<string> =>
  text
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word !== '')
    .map(stem)

/** The words of a title as typed, ordinary ones included. */
const rawWordsOf = (text: string): ReadonlyArray<string> => text.split(/[^\p{L}\p{N}]+/u).filter(word => word !== '')

/** A title's words that name it: every word but the joining ones, ordinary words included, stemmed. */
const threadWordsOf = (label: string): ReadonlyArray<string> =>
  rawWordsOf(label)
    .filter(word => !threadJoining.has(word.toLowerCase()))
    .map(stem)

const swapGroups: ReadonlyMap<string, ReadonlySet<number>> = (() => {
  const groups = new Map<string, Set<number>>()
  swaps.forEach((words, group) => {
    for (const word of words) groups.set(stem(word), (groups.get(stem(word)) ?? new Set()).add(group))
  })
  return groups
})()

/** "sidebar" is typed as one word and named as two. */
const split = (words: ReadonlyArray<string>): ReadonlyArray<string> => words.flatMap(word => (word === 'sidebar' ? ['side', 'bar'] : [word]))

/** Whether two long words differ by one typo: a letter wrong, missing, extra, or two swapped. */
const oneTypo = (left: string, right: string): boolean => {
  if (Math.abs(left.length - right.length) > 1 || Math.min(left.length, right.length) < 6 || left[0] !== right[0]) return false
  let same = 0
  while (same < left.length && left[same] === right[same]) same++
  const a = left.slice(same)
  const b = right.slice(same)
  return a.slice(1) === b.slice(1) || a.slice(1) === b || a === b.slice(1) || (a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2))
}

/** How well a typed word is a part's word: 1 the word itself, 0.8 a swap, 0.7 one typo, 0 not it. */
const fit = (typed: string, name: string): number => {
  if (typed === name) return 1
  const groups = swapGroups.get(name)
  if (groups !== undefined && [...(swapGroups.get(typed) ?? [])].some(group => groups.has(group))) return 0.8
  return oneTypo(typed, name) ? 0.7 : 0
}

/**
 * How well a typed word is a thread title's word: the word itself, or one typo in a long ordinary-free word that no title
 * holds as typed. No swaps: a thread is named by its own words.
 */
const threadFit = (typed: string, title: string, titleStems: ReadonlySet<string>): number => {
  if (typed === title) return 1
  return typed.length >= 6 && !isCommonStem(typed) && !titleStems.has(typed) && oneTypo(typed, title) ? 0.7 : 0
}

/** Every typed word against the name's words, each used once: how much of the name was said, and how exactly. */
const partFit = (typed: ReadonlyArray<string>, name: ReadonlyArray<string>): number => {
  if (typed.length < 2 || typed.length > name.length) return 0
  const left = [...name]
  let sum = 0
  for (const word of typed) {
    const fits = left.map(candidate => fit(word, candidate))
    const best = Math.max(...fits)
    if (best === 0) return 0
    sum += best
    left.splice(fits.indexOf(best), 1)
  }
  // Two swapped words are a guess about a guess: one word must be the name's own.
  const own = typed.some(word => name.some(candidate => word === candidate || oneTypo(word, candidate)))
  return own ? sum / typed.length + typed.length / name.length : 0
}

const add = <Key, Value>(map: Map<Key, Array<Value>>, key: Key, value: Value) => {
  const held = map.get(key)
  if (held === undefined) map.set(key, [value])
  else held.push(value)
}

const byScore = (left: { readonly score: number }, right: { readonly score: number }) => right.score - left.score

const plain = ({ kind, id, label }: Named): NamedThing => ({ kind, id, label })

/** Names found by a word they hold, so a run of typed words is compared with the few names it can mean and not with all. */
class ByWord {
  private readonly holding = new Map<string, Array<Named>>()
  /** What a typed word fits, kept because the same words are read again at every letter. */
  private readonly kept = new Map<string, ReadonlySet<Named>>()
  private readonly match: (typed: string, held: string) => number

  constructor(match: (typed: string, held: string) => number) {
    this.match = match
  }

  put(thing: Named, words: ReadonlyArray<string>) {
    for (const word of new Set(words)) add(this.holding, word, thing)
  }

  /** The names every one of these words fits. */
  fitting(words: ReadonlyArray<string>): ReadonlyArray<Named> {
    const [fewest, ...others] = words.map(word => this.one(word)).toSorted((a, b) => a.size - b.size)
    return fewest === undefined ? [] : [...fewest].filter(thing => others.every(things => things.has(thing)))
  }

  /** The names holding a word that this one fits. */
  one(word: string): ReadonlySet<Named> {
    const kept = this.kept.get(word)
    if (kept !== undefined) return kept
    const things = new Set([...this.holding].flatMap(([held, named]) => (this.match(word, held) > 0 ? named : [])))
    if (this.kept.size >= mostKeptWords) this.kept.clear()
    this.kept.set(word, things)
    return things
  }
}

/**
 * The names of one project, ready to be looked up. Build it once per list of names: a letter typed then costs the words of
 * the draft, not the size of the project.
 */
export class DraftNames {
  private readonly parts: ReadonlyArray<Named>
  /** Files by lower-case path, by name with its extension, and by the three build files with no extension. */
  private readonly files = new Map<string, Array<Named>>()
  /** Files by the words of their bare name, for "the export csv file". */
  private readonly filesByWords = new Map<string, Array<Named>>()
  /** What the last reading found in each clause: a letter typed changes one of them, so only that one is read again. */
  private clauses: ReadonlyMap<string, ReadonlyArray<Found>> = new Map()
  private readonly partsByWord = new ByWord(fit)
  /** Thread titles by their words that are not ordinary: the words a title is named by. */
  private threadsByWord = new ByWord(() => 0)
  /** Every word of every title, as typed: a word a title holds never takes a typo. */
  private titleStems: ReadonlySet<string> = new Set()
  /** Every word of every title that is not a joining word, stemmed: the words a thread's stretch may be made of. */
  private titleWords: ReadonlySet<string> = new Set()
  /** Rare words in each title, counted once when the titles are set: a whole title needs three. */
  private rareCount: ReadonlyMap<string, number> = new Map()
  /** The titles a set of typed words names, kept as the same array while the words stay: a reread offers the same choices. */
  private readonly namedByWords = new Map<string, ReadonlyArray<NamedThing>>()
  /** Every path held, once: a path offered twice is one file. */
  private readonly paths = new Set<string>()

  constructor(catalogue: DraftCatalogue) {
    this.parts = catalogue.parts.map(part => ({ kind: 'part', ...part, words: wordsOf(part.label) }))
    for (const part of this.parts) this.partsByWord.put(part, [...part.words, ...split(part.words)])
    this.addFiles(catalogue.files)
    this.setThreads(catalogue.threads)
  }

  /** A new page of titles or a rename leaves the expensive file index alone. */
  setThreads(threads: DraftCatalogue['threads']) {
    this.namedByWords.clear()
    this.titleStems = new Set(threads.flatMap(({ label }) => wordsOf(label)))
    this.titleWords = new Set(threads.flatMap(({ label }) => threadWordsOf(label)))
    this.threadsByWord = new ByWord((typed, held) => threadFit(typed, held, this.titleStems))
    this.rareCount = new Map(threads.map(({ id, label }) => [id, rawWordsOf(label).filter(word => isRare(word)).length]))
    this.clauses = new Map()
    for (const { id, label } of threads) {
      const words = threadWordsOf(label)
      this.threadsByWord.put({ kind: 'thread', id, label, words }, words)
    }
  }

  /** More files, for a list too long to take in at once without holding up the page: a thousand at a time is one short task. */
  addFiles(paths: ReadonlyArray<string>) {
    for (const path of paths) {
      if (this.paths.has(path)) continue
      this.paths.add(path)
      const label = path.slice(path.lastIndexOf('/') + 1)
      // A name with no dot and no slash ("LICENSE", "notes") is an ordinary word too often: only the build files count.
      if (!label.includes('.') && !path.includes('/') && !exactBareNames.has(label.toLowerCase())) continue
      const bare = label.includes('.') ? label.slice(0, label.lastIndexOf('.')) : label
      const words = wordsOf(bare)
      const file: Named = { kind: 'file', id: path, label, words }
      const keys = new Set([path.toLowerCase()])
      if (label.includes('.') || exactBareNames.has(label.toLowerCase())) keys.add(label.toLowerCase())
      for (const key of keys) add(this.files, key, file)
      if (words.length > 0) add(this.filesByWords, words.toSorted().join(' '), file)
    }
    this.clauses = new Map()
  }

  /** The marks of a draft in reading order: none overlap, and at most `questions` of them ask one. */
  read(text: string, questions = mostQuestions): ReadonlyArray<DraftMark> {
    const visible = DraftNames.visible(text)
    const clauses = new Map<string, ReadonlyArray<Found>>()
    const found = Array.from(visible.matchAll(clause)).flatMap(({ 0: words, index }) => {
      const read = clauses.get(words) ?? this.clauses.get(words) ?? this.readClause(words)
      clauses.set(words, read)
      return read.map(({ mark, score }) => ({ mark: { ...mark, start: mark.start + index, end: mark.end + index }, score }))
    })
    this.clauses = clauses
    return DraftNames.chosen(found, questions)
  }

  /** The draft with everything that is never read turned into line breaks, so every other word keeps its place. */
  private static visible(text: string): string {
    const shown = text.replace(exactWords, words => '\n'.repeat(words.length))
    let from = 0
    let visible = ''
    for (const { start, end } of Mentions.spans(shown)) {
      visible += shown.slice(from, start) + '\n'.repeat(end - start)
      from = end
    }
    return visible + shown.slice(from)
  }

  private readClause(text: string): ReadonlyArray<Found> {
    const tokens = Array.from(text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu), match => ({
      raw: match[0],
      word: stem(match[0]),
      start: match.index,
      end: match.index + match[0].length,
    }))
    return [
      ...this.exactFiles(text),
      ...this.saidFiles(tokens),
      ...DraftNames.values(text),
      ...DraftNames.runs(text, tokens).flatMap(run => this.partsIn(run)),
      ...this.threadsIn(text, tokens),
    ]
  }

  /** Surest first, then longest; what overlaps a surer mark is dropped, and so is a question over the limit. */
  private static chosen(found: ReadonlyArray<Found>, most: number): ReadonlyArray<DraftMark> {
    const kept: Array<DraftMark> = []
    let questions = 0
    for (const { mark } of found.toSorted((a, b) => byScore(a, b) || b.mark.end - b.mark.start - (a.mark.end - a.mark.start))) {
      if (kept.some(other => mark.start < other.end && mark.end > other.start)) continue
      const asks = mark.kind !== 'value' && !mark.sure
      if (asks && questions >= most) continue
      if (asks) questions++
      kept.push(mark)
    }
    return kept.toSorted((a, b) => a.start - b.start)
  }

  /**
   * A path or file name as written. It needs no question only when it is typed letter for letter (capitals too) and holds
   * a slash, or when exactly one file in the project has that name. Otherwise the question lists the files that share it,
   * the root one first; one name shared by five or more files is no name at all.
   */
  private exactFiles(text: string): ReadonlyArray<Found> {
    return Array.from(text.matchAll(writtenPath)).flatMap(match => {
      const written = match[0].replace(/^(?:\.\/)+/u, '')
      const named = this.files.get(written.toLowerCase())
      if (named === undefined || named.length > mostSharedFiles) return []
      const files = named.toSorted((a, b) => Number(a.id.includes('/')) - Number(b.id.includes('/')))
      const [only] = files
      const sure = files.length === 1 && only !== undefined && (written.includes('/') ? only.id === written : only.label === written)
      const mark = DraftNames.thingMark('file', { start: match.index, end: match.index + match[0].length }, files, sure)
      return [{ mark, score: 3 + match[0].length / 100 }]
    })
  }

  /**
   * "the export csv file": a bare name counts only beside the singular word file, after at least two words, one of them
   * rare, and only when exactly one file fits.
   */
  private saidFiles(tokens: ReadonlyArray<Token>): ReadonlyArray<Found> {
    return tokens.flatMap((token, at) => {
      if (token.raw.toLowerCase() !== 'file') return []
      for (let length = Math.min(3, at); length >= 2; length--) {
        const name = tokens.slice(at - length, at)
        const files = this.filesByWords.get(
          name
            .map(({ word }) => word)
            .toSorted()
            .join(' '),
        )
        const start = name[0]?.start
        if (ownFile.test(tokens[at - length - 1]?.raw.toLowerCase() ?? '')) continue
        if (files === undefined || files.length !== 1 || start === undefined || !name.some(word => isRare(word.raw))) continue
        return [{ mark: DraftNames.thingMark('file', { start, end: token.end }, files, false), score: 2.4 }]
      }
      return []
    })
  }

  /** "24px padding", "padding to 24", "8 16 8 16 margin". */
  private static values(text: string): ReadonlyArray<Found> {
    return [numberFirst, propertyFirst].flatMap(pattern =>
      Array.from(text.matchAll(pattern), match => {
        const name = (match.groups?.property ?? '').toLowerCase()
        const property = name.includes('radius') ? 'radius' : name.includes('size') ? 'font-size' : name
        const numbers = (match.groups?.numbers ?? '').split(' ').map(Number)
        return { mark: { kind: 'value', start: match.index, end: match.index + match[0].length, property, numbers } as const, score: 3 }
      }),
    )
  }

  /** Runs of up to five words of one clause that neither start nor end on a joining word. */
  private static runs(text: string, tokens: ReadonlyArray<Token>): ReadonlyArray<Run> {
    return tokens.flatMap((first, at) => {
      if (joining.has(first.word)) return []
      const runs: Array<Run> = []
      for (const [offset, last] of tokens.slice(at, at + longestRun).entries()) {
        if (/\./u.test(text.slice(first.start, last.end))) break
        if (joining.has(last.word)) continue
        const body = tokens.slice(at, at + offset + 1).filter(token => !joining.has(token.word))
        runs.push({ start: first.start, end: last.end, before: tokens[at - 1]?.word, body })
      }
      return runs
    })
  }

  private partsIn(run: Run): ReadonlyArray<Found> {
    const typed = run.body.map(token => token.word)
    const whole = typed.length === 1 && pointsAtPart.test(run.before ?? '') ? oneWordParts.get(typed[0] ?? '') : undefined
    if (typed.length < 2 && whole === undefined) return []
    const possible = whole === undefined ? new Set([...this.partsByWord.fitting(typed), ...this.partsByWord.fitting(split(typed))]) : this.parts
    const hits: Array<Hit> = []
    for (const part of possible) {
      const said = Math.max(partFit(typed, part.words), partFit(split(typed), split(part.words)))
      const score = whole === undefined ? said : part.label.toLowerCase() === whole ? 1.6 : 0
      if (score > 0) hits.push({ thing: part, score })
    }
    const [top, ...others] = hits.toSorted(byScore)
    if (top === undefined) return []
    const close = others.filter(hit => top.score - hit.score < 0.45).map(hit => hit.thing)
    const within = this.parts.filter(part => part.inside === top.thing.id && !close.includes(part))
    return [{ mark: DraftNames.thingMark('part', run, [top.thing, ...close, ...within]), score: top.score + run.body.length / 10 }]
  }

  /**
   * Two ways a draft names a thread, each with one thread or none:
   *  - named: "the orchard stack thread". The words right before "thread" are one stretch of title words (joining words
   *    only between two of them), at least one of them rare; no "a", "new" or the like among the four words before, and no
   *    page word after. Exactly one title holds all of them; two or more titles fit, so no mark.
   *  - whole: the title typed out, in order, with the ordinary words it has left out; at least six words, three of them
   *    rare. The longest title typed out wins; two of one length are a question no one can answer, so no mark.
   * A named thread of one word needs the whole name of exactly one title; a named thread of two or more words does not.
   */
  private threadsIn(text: string, tokens: ReadonlyArray<Token>): ReadonlyArray<Found> {
    return [...this.namedThreads(text, tokens), ...this.wholeThreads(tokens)]
  }

  private namedThreads(text: string, tokens: ReadonlyArray<Token>): ReadonlyArray<Found> {
    return tokens.flatMap((token, at) => {
      if (!threadWord.test(token.raw.toLowerCase())) return []
      if (tokens.slice(Math.max(0, at - 4), at).some(word => notAThread.has(word.raw.toLowerCase()))) return []
      if (uiStems.has(stem(tokens[at + 1]?.raw ?? ''))) return []
      const stretch = this.stretchBefore(text, tokens, at)
      const typed = stretch.filter(word => !threadJoining.has(word.raw.toLowerCase()))
      const [only] = typed
      // The rare word must not be a state: "the paused thread" is a state of a thread, not its name.
      if (only === undefined || !typed.some(word => isRare(word.raw) && !stateEnding.test(word.raw.toLowerCase()))) return []
      const options = this.namedOptions(typed.map(word => word.word))
      if (options.length === 0) return []
      const first = stretch[0] ?? only
      return [{ mark: { kind: 'thread', start: first.start, end: token.end, options, sure: false }, score: 2.5 }]
    })
  }

  /**
   * The words right before "thread" that belong to one thread's name: the word directly before is a title word, and the
   * walk goes back over title words and over joining words that stand between two of them. The first other word stops it.
   * Between the words of the name, and between the last of them and "thread", only spaces or hyphens may stand: any other
   * sign ("·", "/", "(" and the like) ends the walk, so nothing beyond it is taken.
   */
  private stretchBefore(text: string, tokens: ReadonlyArray<Token>, at: number): ReadonlyArray<Token> {
    const stretch: Array<Token> = []
    const threadToken = tokens[at]
    for (let i = at - 1; i >= 0; i--) {
      const word = tokens[i]
      if (word === undefined || articles.has(word.raw.toLowerCase())) break
      const next = stretch[0] ?? threadToken
      if (next !== undefined && !joinedBy.test(text.slice(word.end, next.start))) break
      if (threadJoining.has(word.raw.toLowerCase())) {
        const before = tokens[i - 1]
        if (stretch.length === 0 || before === undefined || !this.titleWords.has(before.word)) break
        stretch.unshift(word)
        continue
      }
      if (!this.titleWords.has(word.word)) break
      stretch.unshift(word)
    }
    return stretch
  }

  /**
   * The one title that the typed words name, as a list of one, or none: exactly one title holds them all (one typo at most).
   * Two or more titles fit, so the draft does not single one out and nothing is marked. Kept by words, so a reread gives
   * the same array.
   */
  private namedOptions(words: ReadonlyArray<string>): ReadonlyArray<NamedThing> {
    const key = JSON.stringify(words)
    const kept = this.namedByWords.get(key)
    if (kept !== undefined) return kept
    const titles = this.threadsByWord.fitting(words).filter(title => {
      const typos = typoCount(words, title.words, this.titleStems)
      return typos >= 0 && typos <= 1
    })
    // A title whose whole name is the typed words, and nothing else, is the one meant, even when longer titles hold them too.
    const whole = titles.filter(title => title.words.length === words.length && typoCount(words, title.words, this.titleStems) === 0)
    const chosen = whole.length > 0 ? whole : titles
    // One word alone names a thread only as the whole name of exactly one title.
    const options = chosen.length === 1 && (words.length >= 2 || whole.length === 1) ? chosen.map(plain) : []
    if (this.namedByWords.size >= mostKeptWords) this.namedByWords.clear()
    this.namedByWords.set(key, options)
    return options
  }

  private wholeThreads(tokens: ReadonlyArray<Token>): ReadonlyArray<Found> {
    const said = tokens.filter(word => !threadJoining.has(word.raw.toLowerCase()))
    const spans = new Map<string, { readonly thing: Named; readonly start: number; readonly end: number }>()
    const typed = said.map(word => word.word)
    for (const [at, word] of said.entries()) {
      for (const title of this.threadsByWord.one(word.word)) {
        if (title.words.length < 6 || (this.rareCount.get(title.id) ?? 0) < 3) continue
        const typos = contiguousTypos(typed, title.words, at, this.titleStems)
        if (typos < 0 || typos > 1) continue
        const last = said[at + title.words.length - 1]
        if (last === undefined) continue
        spans.set(`${word.start}:${last.end}:${title.id}`, { thing: title, start: word.start, end: last.end })
      }
    }
    const bySpan = new Map<string, Array<{ readonly thing: Named; readonly start: number; readonly end: number }>>()
    for (const span of spans.values()) add(bySpan, `${span.start}:${span.end}`, span)
    return [...bySpan.values()].flatMap(candidates => {
      const longest = Math.max(...candidates.map(span => span.thing.words.length))
      const best = candidates.filter(span => span.thing.words.length === longest)
      const [only] = best
      if (only === undefined || best.length !== 1) return []
      return [{ mark: DraftNames.thingMark('thread', only, [only.thing]), score: 2.4 }]
    })
  }

  private static thingMark(kind: ThingKind, at: { readonly start: number; readonly end: number }, things: ReadonlyArray<Named>, sure = false): ThingMark {
    return { kind, start: at.start, end: at.end, options: things.slice(0, mostOptions).map(plain), sure }
  }
}

/** Typos needed to take every typed word into one title's words, each word used once; -1 when one word has no place. */
const typoCount = (typed: ReadonlyArray<string>, title: ReadonlyArray<string>, titleStems: ReadonlySet<string>): number => {
  const left = [...title]
  let typos = 0
  for (const word of typed) {
    const exact = left.indexOf(word)
    if (exact >= 0) {
      left.splice(exact, 1)
      continue
    }
    const near = left.findIndex(candidate => threadFit(word, candidate, titleStems) > 0)
    if (near < 0) return -1
    typos++
    left.splice(near, 1)
  }
  return typos
}

/** A whole title typed out in order from `at`: the typos it needs, or -1 when the typed words do not spell it. */
const contiguousTypos = (typed: ReadonlyArray<string>, title: ReadonlyArray<string>, at: number, titleStems: ReadonlySet<string>): number => {
  if (at + title.length > typed.length) return -1
  let typos = 0
  for (const [offset, word] of title.entries()) {
    const score = threadFit(typed[at + offset] ?? '', word, titleStems)
    if (score === 0) return -1
    if (score < 1) typos++
  }
  return typos
}
