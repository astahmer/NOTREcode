import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Question, QuestionBoard, QuestionBoardCounts, QuestionBoardGroups, QuestionRow, WorkLink } from './question-contracts.ts'
import { Mockups } from './mockup-contracts.ts'
import { Refusal } from './refusal.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Base64Url } from 'effect/encoding'
import { Option, Result, Schema } from 'effect'

/**
 * The one list the Questions card and panel read (`plugins/agent-loop/README.md`): a pure
 * projection over questions and, when the workstream plugin is loaded, the work items the person asked for. Rows keep
 * their own lifecycle's words; only grouping, ordering and the card's short list are normalized here, so the same rows
 * give the same list whatever wrote them.
 */

/** The kinds that point at the change itself, once it exists. */
const workKinds: ReadonlySet<string> = new Set(['change', 'commit', 'revset', 'pr'])
/** The kinds the revision graph opens on: a plan or a change request is a different view. */
const vcsKinds: ReadonlySet<string> = new Set(['change', 'commit', 'revset'])
/** The kinds that mean the answer created follow-up work: only then a missing work link is worth flagging. */
const followUpKinds: ReadonlySet<string> = new Set(['ask', 'plan', 'phase', 'check'])

/** The answer as the transcript's record says it ("Concise, with examples"): picks and own words alike, unquoted. */
const saidOf = (answer: {
  readonly selected: ReadonlyArray<string>
  readonly attachments?: ReadonlyArray<{ readonly name?: string; readonly uri: string }>
  readonly custom: string | null
}): string =>
  Refusal.said(answer) ??
  [...answer.selected, ...(answer.attachments ?? []).map(file => file.name ?? file.uri), ...(answer.custom === null ? [] : [answer.custom])].join(', ')

const answered = (question: Question): string => `→ ${saidOf(question.answer ?? { selected: [], custom: null })}`

/** The card's one line for a question: its answer, its state, or the reply waiting for the person to confirm it. */
const proposalSaid = (proposal: { readonly selected: ReadonlyArray<string>; readonly custom: string | null }) => saidOf(proposal)

const questionDetail = (question: Question): string => {
  if (question.status === 'open') return question.proposal === undefined ? '' : `reply ready: ${proposalSaid(question.proposal)}`
  if (question.status === 'answered') return answered(question)
  if (question.status === 'skipped') return 'Skipped'
  if (question.status === 'withdrawn') return 'Withdrawn'
  return 'Expired · no answer'
}

/** A commit or change id as a meta line reads it: eight characters, as `jj log` and GitHub shorten them. */
const shortIdKinds: ReadonlySet<string> = new Set(['change', 'commit'])

/** Where the question's answer points, when a change or revision is linked: the link the list presses, its id short. */
const workLink = (question: Question): WorkLink | null => {
  const link = question.links.find(each => vcsKinds.has(each.kind))
  if (link === undefined) return null
  return link.label !== undefined || !shortIdKinds.has(link.kind) ? link : { ...link, label: link.value.slice(0, 8) }
}

const answerKindOf = (answer: {
  readonly selected: ReadonlyArray<string>
  readonly attachments?: ReadonlyArray<{ readonly name?: string; readonly uri: string }>
  readonly custom: string | null
}): 'none' | 'text' | 'choice' => {
  if (answer.selected.length > 0) return 'choice'
  return answer.custom === null && !answer.attachments?.length ? 'none' : 'text'
}

const historyStates: ReadonlySet<string> = new Set(['skipped', 'withdrawn', 'expired', 'closed', 'declined'])

/** The one word a row's state reads in, in the panel and on the card: an open question needs the person, an ask is open. */
const stateWords = {
  open: 'Open',
  answered: 'Answered',
  skipped: 'Skipped',
  withdrawn: 'Withdrawn',
  expired: 'Expired',
  decided: 'Decided',
  built: 'Built',
  landed: 'Landed',
  closed: 'Closed',
  declined: 'Declined',
} satisfies Record<QuestionRow['status'], string>

/** The words a row's state reads in, one place for the panel and the card. */
export class QuestionState {
  static readonly text = (row: Pick<QuestionRow, 'status' | 'needsPerson'>): string => (row.needsPerson ? 'Needs you' : stateWords[row.status])

  static readonly tone = (row: Pick<QuestionRow, 'status' | 'needsPerson'>): 'waiting' | 'answered' | 'history' =>
    row.needsPerson ? 'waiting' : historyStates.has(row.status) ? 'history' : 'answered'
}

const questionMark = (question: Question): QuestionRow['mark'] => {
  if (question.status === 'open') return 'waiting'
  return question.status === 'answered' ? 'done' : 'idle'
}

/** How the reader names the people on a row, one place for the panel and the card. */
export class QuestionNames {
  /** A participant as the reader names them: You for the reader, an agent's, person's or MCP client's bare name for anyone else. */
  static readonly of = (participant: string, viewer: string): string =>
    participant === viewer || participant === '' ? 'You' : participant.replace(/^(agent|person|mcp):/u, '')

  /** Who asked a row: You for what the reader asked, else the asker's name. */
  static readonly asker = (row: Pick<QuestionRow, 'direction' | 'participant'>, viewer: string): string =>
    row.direction === 'me-asked' ? 'You' : QuestionNames.of(row.participant ?? '', viewer)
}

/** The card's second line: an open question has none (its header says how many wait), a settled one its answer's words. */
const cardDetailOf = (row: QuestionRow): string => {
  if (row.direction === 'me-asked') return row.status === 'open' && !row.needsPerson ? '' : QuestionState.text(row)
  if (row.status === 'open') return ''
  return row.answer === null ? row.detail : saidOf(row.answer)
}

const fencedBlock = /^```[^\n]*\n[\s\S]*?\n```[ \t]*$/gmu

export class QuestionLine {
  /** A question's one line, as the card, a folded panel row and the folded dock read it: its words, its fenced blocks (a preview, code) left to the open body. */
  static readonly of = (text: string): string => {
    const words = text.replace(fencedBlock, ' ').replace(/\s+/gu, ' ').trim()
    return words === '' ? text : words
  }
}

/**
 * When a row last moved, as the card's narrow column and the panel's meta line both read it: how long an open question
 * has waited (`40m`, `2d`), else when it was answered or settled (`5m`, `Dec 7`).
 */
const ageOfRow = (row: QuestionRow, now: number): string => {
  if (row.answer !== null) return TextKit.recent({ now, at: row.answer.at })
  const at = row.askedAt ?? row.updatedAt
  if (at === null) return ''
  return row.source === 'question' && row.status === 'open' ? TextKit.age({ now, at, style: 'row' }) : TextKit.recent({ now, at })
}

/** One question as a row of the list. */
export const questionRowOf = (question: Question): QuestionRow => {
  const followUp = question.links.some(link => followUpKinds.has(link.kind))
  const hasWork = question.links.some(link => workKinds.has(link.kind))
  const updatedAt = Math.max(question.createdAt, question.answer?.at ?? 0, question.proposal?.at ?? 0)
  return {
    id: `q:${question.id}`,
    source: 'question',
    direction: 'asked-me',
    directionText: 'Asked you',
    participant: question.askedBy,
    threadId: question.threadId,
    anchor: null,
    text: question.question,
    ...(question.review === undefined
      ? {}
      : {
          review: {
            changes: question.review.changes,
            ...(question.review.comment === undefined ? {} : { comment: question.review.comment }),
            ...(question.review.refused === undefined ? {} : { refused: question.review.refused }),
          },
        }),
    ...(question.mockup === undefined
      ? {}
      : { mockup: { decisions: question.mockup.decisions.length, progress: Mockups.progress(question.mockup.decisions) } }),
    detail: questionDetail(question),
    cardDetail: '',
    cardText: '',
    cardValue: '',
    cardWho: '',
    cardWhoName: '',
    cardMark: '',
    cardNewAt: null,
    othersAnsweredAt: null,
    age: '',
    latestAnswer: false,
    mark: questionMark(question),
    status: question.status,
    options: question.options.map(option => ({
      label: option.label,
      description: option.description ?? null,
      ...(option.recommended === true ? { recommended: true } : {}),
    })),
    multiSelect: question.multiSelect,
    allowCustom: question.allowCustom,
    answer:
      question.answer === null
        ? null
        : {
            kind: answerKindOf(question.answer),
            text: saidOf(question.answer),
            ...(question.answer?.attachments === undefined ? {} : { attachments: question.answer.attachments }),
            selected: question.answer.selected,
            custom: question.answer.custom,
            by: question.answer.by,
            at: question.answer.at,
            messageId: question.answer.fromMessageId ?? null,
          },
    proposal:
      question.proposal === undefined
        ? null
        : {
            messageId: question.proposal.messageId,
            selected: question.proposal.selected,
            custom: question.proposal.custom,
            by: question.proposal.by,
            at: question.proposal.at,
          },
    links: question.links,
    link: workLink(question),
    askedAt: question.createdAt,
    answeredAt: question.answer?.at ?? null,
    updatedAt,
    expiresAt: question.expiresAt,
    needsPerson: question.status === 'open',
    followUp,
    missingWorkLink: followUp && !hasWork,
    path: null,
    line: null,
  }
}

/** The states that settled without an answer: the history tab, and the SQL group count in agent-loop names the same list. */
export const historyStatuses: ReadonlyArray<string> = ['skipped', 'withdrawn', 'expired', 'closed', 'declined']
const historyOf: ReadonlySet<string> = new Set(historyStatuses)

/** The tab a row reads in: what waits on the person (an open question, or an ask whose next step is theirs), the answered rest, and history. */
type BoardGroup = 'open' | 'answered' | 'history'
const groupOf = (row: Pick<QuestionRow, 'needsPerson' | 'status'>): BoardGroup =>
  row.needsPerson || row.status === 'open' ? 'open' : historyOf.has(row.status) ? 'history' : 'answered'

/** The three values every read sorts a row by (ascending rank, then newest first, then the row id descending). */
interface RowKey {
  readonly rank: number
  readonly at: number
  readonly id: string
}

/** What waits on the person first. Rank is the only thing the tabs do not share: the cursor carries it. */
const keyOf = (row: Pick<QuestionRow, 'needsPerson' | 'updatedAt' | 'id'>): RowKey => ({
  rank: row.needsPerson ? 0 : 1,
  at: row.updatedAt ?? 0,
  id: row.id,
})

/** Negative when `left` comes first in the list: the one total order every page, count and cursor follows. */
const compareKeys = (left: RowKey, right: RowKey): number =>
  left.rank - right.rank || right.at - left.at || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)

/** The opaque `after` cursor of a page's last row. */
const cursorOf = (key: RowKey): string => Base64Url.encode(JSON.stringify([key.rank, key.at, key.id]))

const cursorShape = Schema.fromJsonString(Schema.Tuple([Schema.Int, Schema.Int, Schema.String]))
const decodeCursor = Schema.decodeUnknownOption(cursorShape)

/** The key a cursor names, or none when the text is not one a read gave (the caller says to read from the start). */
const readCursor = (text: string): Option.Option<RowKey> =>
  Option.flatMap(Result.getSuccess(Base64Url.decodeString(text)), json => Option.map(decodeCursor(json), ([rank, at, id]) => ({ rank, at, id })))

/** Every word of a search must be in the haystack (case aside); `^` before a word is the caret a plan line anchors an ask with. */
const searchWords = (search: string): ReadonlyArray<string> =>
  search
    .toLowerCase()
    .split(/\s+/u)
    .map(word => word.replace(/^\^/u, ''))
    .filter(word => word !== '')

/**
 * The search words of a row: its id without the `q:`/`a:` kind, its question words, about, the answer's picks and own
 * words, and its links. The same fields `questions.ts` matches in SQL (`haystack`), so a search finds the same rows in
 * both places; the detail line and the direction words are not searched (SQL has no such field, so they went).
 */
const rowHaystack = (row: QuestionRow): string =>
  `${row.id.replace(/^[qa]:/u, '')} ${row.text} ${row.about ?? ''} ${row.answer === null ? '' : [...row.answer.selected, row.answer.custom ?? ''].join(' ')} ${row.links.map(link => `${link.kind} ${link.value} ${link.label ?? ''}`).join(' ')}`.toLowerCase()

const matchesSearch = (words: ReadonlyArray<string>, haystack: string): boolean => words.every(word => haystack.includes(word))

/**
 * The spellings of one search word a SQL `lower()` haystack can hold: SQLite lowers ASCII letters only, so a non-ASCII
 * letter keeps the case it was written in. The word as typed (lower case) and the same word with its non-ASCII letters
 * in upper case (`écris` → `Écris`) cover both: `questions.ts` matches either with `instr`.
 */
const searchSpellings = (word: string): ReadonlyArray<string> => {
  const upper = [...word].map(letter => ((letter.codePointAt(0) ?? 0) <= 0x7f ? letter : letter.toUpperCase())).join('')
  return upper === word ? [word] : [word, upper]
}

/** A page's size: 50 rows of one tab, 100 of the thread card's whole list. */
const boardLimit = (group: BoardGroup | null | undefined): number => (group === null || group === undefined ? 100 : 50)

/** Whether a row comes after a cursor's key in the one total order: the keyset a page reads past. */
const afterCursor = (row: Pick<QuestionRow, 'needsPerson' | 'updatedAt' | 'id'>, cursor: RowKey): boolean => compareKeys(keyOf(row), cursor) > 0

/**
 * The page of rows of one read, merged and cut: sorted by the one total order, the first `limit` kept, and `next` the
 * cursor of the last kept row when `more` says rows follow (or more rows than `limit` were given). The question rows and
 * the workstream's asks both cut through it, so a page reads the same whichever rows it merges.
 */
const pageOf = (rows: ReadonlyArray<QuestionRow>, limit: number, more: boolean) => {
  const sorted = ordered(rows)
  const kept = sorted.slice(0, limit)
  const last = kept[kept.length - 1]
  return { rows: kept, next: (more || sorted.length > limit) && last !== undefined ? cursorOf(keyOf(last)) : null }
}

/** How many rows each tab holds, counted over a list of rows that was not cut. */
const groupCountsOf = (rows: ReadonlyArray<QuestionRow>): QuestionBoardGroups => ({
  open: rows.filter(row => groupOf(row) === 'open').length,
  answered: rows.filter(row => groupOf(row) === 'answered').length,
  history: rows.filter(row => groupOf(row) === 'history').length,
  needs: rows.filter(row => row.needsPerson).length,
})

/** Two counts over disjoint rows (a question's and an ask's) as one. */
const sumGroups = (left: QuestionBoardGroups, right: QuestionBoardGroups): QuestionBoardGroups => ({
  open: left.open + right.open,
  answered: left.answered + right.answered,
  history: left.history + right.history,
  needs: left.needs + right.needs,
})

const ordered = (rows: ReadonlyArray<QuestionRow>): ReadonlyArray<QuestionRow> =>
  rows.toSorted((left, right) => compareKeys(keyOf(left), keyOf(right)) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))

/**
 * What waits on the person, a question asked again in one thread once (its newest copy, as the rows come newest first):
 * the inbox folds the same asks into one row, so the card counts and lists them as the inbox does.
 */
const waitingOf = (rows: ReadonlyArray<QuestionRow>): ReadonlyArray<QuestionRow> => {
  const seen = new Set<string>()
  return rows.filter(row => {
    if (!row.needsPerson) return false
    const key = row.threadId === null ? row.id : `${row.threadId}\u0000${row.text}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The thread card's short list: what the person must answer, the newest own ask in flight, then the newest answer. */
const cardOf = (rows: ReadonlyArray<QuestionRow>): ReadonlyArray<QuestionRow> => {
  const waiting = waitingOf(rows).slice(0, 3)
  // The person's own ask, while it is in flight: the card's one "You asked" row, never a label on every row.
  const asked = rows.find(row => row.direction === 'me-asked' && !historyOf.has(row.status))
  const newest = rows.find(row => !row.needsPerson && row.status !== 'open' && !historyOf.has(row.status) && row.id !== asked?.id)
  return [...waiting, ...(asked === undefined || waiting.includes(asked) ? [] : [asked]), ...(newest === undefined || waiting.includes(newest) ? [] : [newest])]
}

/** A visual review that waits is a line above the composer, with its number: the thread card leaves it there. */
const listedOf = (rows: ReadonlyArray<QuestionRow>): ReadonlyArray<QuestionRow> => rows.filter(row => row.review === undefined || !row.needsPerson)

const countsOf = (rows: ReadonlyArray<QuestionRow>): QuestionBoardCounts => ({
  total: rows.length,
  needsYou: waitingOf(rows).length,
  waiting: waitingOf(listedOf(rows)).length,
  listed: listedOf(rows).length,
  open: rows.filter(row => row.status === 'open').length,
  answered: rows.filter(row => row.status === 'answered').length,
  history: rows.filter(row => historyOf.has(row.status)).length,
  landed: rows.filter(row => row.status === 'landed').length,
  withdrawn: rows.filter(row => row.status === 'withdrawn').length,
  missingWorkLink: rows.filter(row => row.missingWorkLink).length,
})

/**
 * The row under "Latest answer" reads as the transcript's decision row: the asker's mark and the question, then
 * "✓ Concise · You answered · now". Its avatar is the asker, drawn as their mark (no initial tile the transcript lacks).
 */
const latestOf = (latest: QuestionRow, viewer: string): QuestionRow => {
  const by = latest.answer?.by ?? latest.participant ?? ''
  const who = `${QuestionNames.of(by, viewer)} answered`
  return {
    ...latest,
    latestAnswer: true,
    cardMark: 'done',
    cardNewAt: null,
    cardWho: latest.direction === 'me-asked' ? viewer : (latest.participant ?? ''),
    cardWhoName: QuestionNames.asker(latest, viewer),
    cardValue: latest.age === '' ? who : `${who} · ${latest.age}`,
  }
}

/** A CLI's stored "codex asks: …" reads in the past once nothing waits on it: "codex asked: …", as the transcript says. */
const textOf = (row: QuestionRow): string => (row.needsPerson || row.status === 'open' ? row.text : row.text.replace(/^(\S+) asks: /u, '$1 asked: '))

/**
 * One row as the board shows it, from the row alone: its text in the past tense once settled, its age, and the card's
 * words. A row opened by id (`opened`) goes through the same function as a tab's page, so both read it alike. The row
 * a list marks as "Latest answer" is the one part a list decides, so `questionBoardOf` adds that itself.
 */
const boardRowOf = (row: QuestionRow, options: { readonly now: number; readonly viewer: string }): QuestionRow => {
  const viewer = options.viewer
  const updatedAt = row.updatedAt ?? row.askedAt
  // Who asked and when, the card row's meta line under its question ("coder · 40m"), as the panel's rows say it.
  const age = ageOfRow(row, options.now)
  return {
    id: row.id,
    source: row.source,
    direction: row.direction,
    directionText: row.directionText,
    participant: row.participant,
    threadId: row.threadId,
    anchor: row.anchor,
    text: textOf(row),
    ...(row.about === undefined ? {} : { about: row.about }),
    ...(row.review === undefined ? {} : { review: row.review }),
    ...(row.mockup === undefined ? {} : { mockup: row.mockup }),
    detail: row.detail,
    cardDetail: cardDetailOf(row),
    cardText: QuestionLine.of(row.text),
    cardValue: age === '' ? QuestionNames.asker(row, viewer) : `${QuestionNames.asker(row, viewer)} · ${age}`,
    cardWho: row.direction === 'me-asked' ? viewer : (row.participant ?? ''),
    cardWhoName: QuestionNames.asker(row, viewer),
    cardMark: row.cardMark,
    cardNewAt: updatedAt,
    othersAnsweredAt: row.answer === null || row.answer.by === viewer ? null : row.answer.at,
    age,
    latestAnswer: row.latestAnswer,
    mark: row.mark,
    status: row.status,
    options: row.options,
    multiSelect: row.multiSelect,
    allowCustom: row.allowCustom,
    answer: row.answer,
    proposal: row.proposal,
    links: row.links,
    link: row.link,
    askedAt: row.askedAt,
    answeredAt: row.answeredAt,
    updatedAt,
    expiresAt: row.expiresAt,
    needsPerson: row.needsPerson,
    followUp: row.followUp,
    missingWorkLink: row.missingWorkLink,
    path: row.path,
    line: row.line,
  }
}

/** A list of rows as the board reads: ordering, the card's short list and the counts, from the rows alone. */
export const questionBoardOf = (rows: ReadonlyArray<QuestionRow>, options: { readonly now?: number; readonly viewer: string }): QuestionBoard => {
  const now = options.now ?? WallClock.currentTimeMillis()
  const viewer = options.viewer
  const sorted = ordered(rows).map(row => boardRowOf(row, { now, viewer }))
  const card = cardOf(listedOf(sorted))
  const latest = card.find(row => !row.needsPerson && row.status !== 'open' && !historyOf.has(row.status))
  const marked = latest === undefined ? sorted : sorted.map(row => (row.id === latest.id ? latestOf(row, viewer) : row))
  const listed = listedOf(marked)
  return {
    viewer,
    rows: marked,
    listed,
    card: latest === undefined ? card : card.map(row => marked.find(each => each.id === row.id) ?? row),
    unanswered: listed.filter(row => row.needsPerson || row.status === 'open'),
    answered: marked.filter(row => row.status === 'answered'),
    counts: countsOf(marked),
    settled: listed.length > 0 && listed.every(row => row.status === 'answered') ? 'answered' : '',
    // The rows given are the whole list: no cursor, no opened row, no othersAnswered. A paged caller replaces the groups and the rest.
    groups: groupCountsOf(marked),
    next: null,
    opened: null,
    othersAnswered: [],
  }
}

/** The board's row helpers under one name: the page, the groups, the search and the cursor the questions and the workstream share. */
export class QuestionBoardRows {
  static readonly groupOf = groupOf
  static readonly keyOf = keyOf
  static readonly compareKeys = compareKeys
  static readonly readCursor = readCursor
  static readonly searchWords = searchWords
  static readonly rowHaystack = rowHaystack
  static readonly matchesSearch = matchesSearch
  static readonly searchSpellings = searchSpellings
  static readonly boardLimit = boardLimit
  static readonly afterCursor = afterCursor
  static readonly pageOf = pageOf
  static readonly groupCountsOf = groupCountsOf
  static readonly sumGroups = sumGroups
  static readonly boardRowOf = boardRowOf
}
