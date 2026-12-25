import { QuestionAnswers } from '@notrecode/agent-loop/question-answers'
import { ContentHash } from '@notrecode/kernel/hash'
import { Option } from 'effect'
import type { AskLine, WorkId } from './markdown.ts'

/**
 * Which asks a person's messages and annotations propose (WH30): one per bullet or sentence, state `open`, `seen:` set,
 * annotations first and weighted above their message's bullets. A proposal that paraphrases a live ask keeps that ask's
 * id in `dupe:` and is not counted twice. Pure and deterministic: the same messages give the same ids, so a preview and
 * the write that follows name the same asks.
 */

export interface CaptureMessage {
  readonly seq: number
  readonly text: string
  readonly reason?: string | undefined
}

export interface CaptureAnnotation extends CaptureMessage {
  readonly message: number
}

export interface CaptureResult {
  readonly proposed: ReadonlyArray<CaptureProposal>
  readonly skipped: number
  /** The asks the work files already hold from these same messages: skipped as lines, still this thread's asks. */
  readonly held: ReadonlyArray<WorkId>
}

interface CaptureProposal {
  readonly id: WorkId
  readonly text: string
  readonly state: 'open'
  readonly seen: string
  readonly dupe: WorkId | null
  readonly reason: string | null
}

/** Lower-case Crockford base32, the alphabet the hierarchy's ids use. */
const alphabet = '0123456789abcdefghjkmnpqrstvwxyz'

/**
 * 40 bits of the seed, in the tamper-free alphabet; salted only to step around an id a work file already holds. The
 * content address is the workspace's one (`ContentHash.long` mixes both offset bases in one pass), so the salt rides
 * the seed instead of a hand-rolled mixing loop.
 */
const idFor = (seed: string, taken: ReadonlySet<string>): WorkId => {
  for (let salt = 0; ; salt++) {
    let bits = BigInt(`0x${ContentHash.long(`${seed}#${salt}`).slice(0, 10)}`)
    let id = ''
    for (let position = 0; position < 8; position++) {
      id += alphabet[Number(bits & 31n)]
      bits >>= 5n
    }
    if (!taken.has(id)) return id
  }
}

const stopwords = new Set(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'it', 'is', 'be', 'and', 'or', 'for', 'with', 'that', 'this', 'would', 'should', 'could'])

const tokensOf = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter(token => token.length > 1 && !stopwords.has(token))

/** How much of two asks' words are the same: two people restating one request score near 1. */
const similarity = (left: string, right: string): number => {
  const leftTokens = tokensOf(left)
  const rightTokens = tokensOf(right)
  const union = new Set([...leftTokens, ...rightTokens])
  if (union.size === 0) return 0
  const shared = [...new Set(leftTokens)].filter(token => rightTokens.includes(token)).length
  return shared / union.size
}

const sameAsk = 0.6

/** Two ask lines are the same ask when their words are: the key that keeps a re-run from writing it again. */
const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

const bulletMark = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/u

const bulletsOf = (text: string): ReadonlyArray<string> =>
  text
    .split(/\r?\n/u)
    .flatMap(line => {
      const match = bulletMark.exec(line)
      return match?.[1] === undefined ? [] : [match[1].trim()]
    })
    .filter(chunk => chunk.length > 0)

/**
 * Where a sentence ends: at a line break, or after `.`, `!` or `?`. Two or three dots followed by a lowercase word are a
 * pause in one sentence ("you do it by hand.. just make a tool"), and `e.g.`, `i.e.`, `vs.` and `cf.` never end one.
 */
const sentenceEnd = /(?<=[.!?])(?<!\b(?:[Ee]\.g|[Ii]\.e|vs|cf)\.)(?!(?<=\.\.)[^\S\r\n]+\p{Ll})\s+|\r?\n+/u

/** One bullet is one ask; a message without bullets gives one ask per sentence (never per clause). */
const chunksOf = (text: string): ReadonlyArray<string> => {
  const bullets = bulletsOf(text)
  if (bullets.length > 0) return bullets
  return text
    .split(sentenceEnd)
    .map(chunk => chunk.trim())
    .filter(chunk => chunk.length > 0)
}

/**
 * What one message of a person may ask for. In answers to question cards the question is an agent's text and a plain choice
 * belongs to it, so only the words the person added count: their bullets, else the remark whole, however many sentences.
 */
const requestsIn = (text: string): ReadonlyArray<string> =>
  Option.match(QuestionAnswers.allFromText(text), {
    onNone: () => chunksOf(text),
    onSome: answers =>
      answers.flatMap(({ custom }) => {
        if (custom === null) return []
        const bullets = bulletsOf(custom)
        return bullets.length > 0 ? bullets : [custom.replace(/\s+/gu, ' ').trim()]
      }),
  })

/** Too short to be a request: a filler sentence, not an ask the owner would confirm. */
const shortestAsk = 12

const proposalFor = (input: {
  readonly text: string
  readonly seen: string
  readonly reason: string | null
  readonly taken: Set<string>
  readonly canonicals: Array<{ readonly id: WorkId; readonly text: string }>
}): CaptureProposal => {
  const canonical = input.canonicals
    .map(each => ({ id: each.id, score: similarity(input.text, each.text) }))
    .filter(each => each.score >= sameAsk)
    .sort((left, right) => right.score - left.score)[0]
  const id = idFor(`${input.seen}:${input.text.toLowerCase()}`, input.taken)
  input.taken.add(id)
  const proposal: CaptureProposal = { id, text: input.text, state: 'open', seen: input.seen, dupe: canonical?.id ?? null, reason: input.reason }
  if (canonical === undefined) input.canonicals.push({ id, text: input.text })
  return proposal
}

export const proposeCaptures = (input: {
  readonly messages: ReadonlyArray<CaptureMessage>
  readonly annotations: ReadonlyArray<CaptureAnnotation>
  readonly existing: ReadonlyArray<Pick<AskLine, 'id' | 'text' | 'state' | 'seen'>>
  readonly cursor?: number | undefined
}): CaptureResult => {
  const cursor = input.cursor ?? 0
  const taken = new Set<string>(input.existing.map(ask => ask.id))
  const canonicals = input.existing.filter(ask => ask.state !== 'declined').map(ask => ({ id: ask.id, text: ask.text }))
  const captured = new Map(input.existing.flatMap(ask => (ask.seen === null ? [] : [[`${ask.seen}\u0000${normalize(ask.text)}`, ask.id] as const])))
  const proposals: Array<CaptureProposal> = []
  const held = new Set<WorkId>()
  let skipped = 0
  const capture = (seq: number, text: string, reason: string | null) => {
    for (const chunk of requestsIn(text)) {
      if (chunk.length < shortestAsk) continue
      const seen = `#${String(seq)}`
      const known = captured.get(`${seen}\u0000${normalize(chunk)}`)
      if (known !== undefined) {
        skipped += 1
        held.add(known)
        continue
      }
      proposals.push(proposalFor({ text: chunk, seen, reason, taken, canonicals }))
    }
  }
  for (const annotation of [...input.annotations].sort((left, right) => left.seq - right.seq))
    if (annotation.seq > cursor) capture(annotation.seq, annotation.text, annotation.reason ?? null)
  for (const message of [...input.messages].sort((left, right) => left.seq - right.seq))
    if (message.seq > cursor) capture(message.seq, message.text, message.reason ?? null)
  return { proposed: proposals, skipped, held: [...held] }
}
