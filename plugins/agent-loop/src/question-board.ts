import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Question, QuestionBoard, QuestionBoardCounts, QuestionRow, WorkLink } from './question-contracts.ts'
import { Mockups } from './mockup-contracts.ts'
import { Refusal } from './refusal.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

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

const historyOf: ReadonlySet<string> = new Set(['skipped', 'withdrawn', 'expired', 'closed', 'declined'])

const inFlight: ReadonlySet<string> = new Set(['open', 'built', 'decided'])

/** What waits on the person first, then work in flight, then what is answered; history last, each newest first. */
const rankOf = (row: QuestionRow): number => {
  if (row.needsPerson) return 0
  if (historyOf.has(row.status)) return 3
  return inFlight.has(row.status) ? 1 : 2
}

const ordered = (rows: ReadonlyArray<QuestionRow>): ReadonlyArray<QuestionRow> =>
  rows.toSorted(
    (left, right) =>
      rankOf(left) - rankOf(right) || (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || (left.text < right.text ? -1 : left.text > right.text ? 1 : 0),
  )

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

/** A list of rows as the board reads: ordering, the card's short list and the counts, from the rows alone. */
export const questionBoardOf = (rows: ReadonlyArray<QuestionRow>, options: { readonly now?: number; readonly viewer: string }): QuestionBoard => {
  const now = options.now ?? WallClock.currentTimeMillis()
  const viewer = options.viewer
  const aged = ordered(rows).map(row => ({
    ...row,
    text: textOf(row),
    updatedAt: row.updatedAt ?? row.askedAt,
    cardDetail: cardDetailOf(row),
    cardText: QuestionLine.of(row.text),
    age: ageOfRow(row, now),
  }))
  // Who asked and when, the card row's meta line under its question ("coder · 40m"), as the panel's rows say it.
  const sorted = aged.map(row => ({
    ...row,
    cardValue: row.age === '' ? QuestionNames.asker(row, viewer) : `${QuestionNames.asker(row, viewer)} · ${row.age}`,
    cardNewAt: row.updatedAt,
    othersAnsweredAt: row.answer === null || row.answer.by === viewer ? null : row.answer.at,
    cardWho: row.direction === 'me-asked' ? viewer : (row.participant ?? ''),
    cardWhoName: QuestionNames.asker(row, viewer),
  }))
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
  }
}
