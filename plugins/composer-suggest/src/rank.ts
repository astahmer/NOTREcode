import type { Suggestion, SuggestionCandidate } from './contracts.ts'

/** What was typed before the caret: the current line and the word at the caret. */
export interface Typed {
  readonly line: string
  readonly word: string
}

const day = 86_400_000

/** Typed characters a match needs before it is sure: a line says more the longer it gets, a word sooner. */
const sureAt = { line: 12, word: 6 } as const
/** The fewest non-blank characters a line or a word needs before anything is offered. */
const fewest = { line: 4, word: 3 } as const

/**
 * Known key shapes, and `name = value` lines that name a secret. A suggestion that holds one is never shown: the draft
 * goes to a model and into history, and Tab is easy to press.
 */
const secretShapes: ReadonlyArray<RegExp> = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bAIza[0-9A-Za-z_-]{30,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/u,
  /\b(?:password|passwd|secret|token|api[_-]?key)\b\s*[:=]\s*["']?[^\s"']{6,}/iu,
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
]

/** A long run of letters and digits mixed, the shape of a generated key or token. */
const randomRun = /[A-Za-z0-9+=_-]{32,}/gu

const looksRandom = (run: string): boolean => /\d/u.test(run) && /[A-Za-z]/u.test(run)

/** Whether a text looks like it holds a secret. */
const looksSecret = (text: string): boolean => secretShapes.some(shape => shape.test(text)) || (text.match(randomRun) ?? []).some(looksRandom)

/**
 * The line and word before the caret, or null when nothing should be offered there: an empty draft (the empty message
 * box has its own next-prompt suggestion), a caret with text after it on its line, or a blank line.
 */
const typedAt = (draft: string, caret: number): Typed | null => {
  if (draft.trim() === '') return null
  const at = Math.min(Math.max(caret, 0), draft.length)
  const after = draft.slice(at)
  const lineEnd = after.indexOf('\n')
  if ((lineEnd === -1 ? after : after.slice(0, lineEnd)).trim() !== '') return null
  const before = draft.slice(0, at)
  const line = before.slice(before.lastIndexOf('\n') + 1).trimStart()
  if (line.trim() === '') return null

  return { line, word: /\S*$/u.exec(line)?.[0] ?? '' }
}

/** How sure a candidate is, from 0 to 1: the typed length it matches, how recent it is and how often it came. */
const scoreOf = (candidate: SuggestionCandidate, typedLength: number, now: number): number => {
  const match = Math.min(1, typedLength / sureAt[candidate.reach])
  const recency = candidate.at <= 0 ? 0.5 : Math.exp(-Math.max(0, now - candidate.at) / (14 * day))
  const frequency = 1 - 1 / (1 + Math.max(candidate.count, 1))

  return match * (0.4 + 0.3 * recency + 0.3 * frequency)
}

/** The part of `text` after `typed`, up to its line's end and `maxLength` (cut at a space when it can); null when it does not start so. */
const restOf = (text: string, typed: string, maxLength: number): string | null => {
  if (text.length <= typed.length || text.slice(0, typed.length).toLowerCase() !== typed.toLowerCase()) return null
  const rest = text.slice(typed.length).split('\n')[0] ?? ''
  const space = rest.lastIndexOf(' ', maxLength)
  const kept = rest.length <= maxLength ? rest : rest.slice(0, space > 0 ? space : maxLength)
  const trimmed = kept.trimEnd()

  return trimmed === '' ? null : trimmed
}

export interface RankOptions {
  readonly now: number
  readonly minScore: number
  readonly maxLength: number
}

/** The one suggestion to show, or null when none is clear enough or every one looks like a secret. */
const best = (candidates: ReadonlyArray<SuggestionCandidate>, typed: Typed, options: RankOptions): Suggestion | null => {
  let top: Suggestion | null = null
  for (const candidate of candidates) {
    const prefix = candidate.reach === 'line' ? typed.line : typed.word
    if (prefix.trim().length < fewest[candidate.reach]) continue
    const text = restOf(candidate.text, prefix, options.maxLength)
    if (text === null || looksSecret(candidate.text)) continue
    const score = scoreOf(candidate, prefix.length, options.now)
    if (score >= options.minScore && (top === null || score > top.score)) top = { text, source: candidate.source, score }
  }

  return top
}

export const Ranking = { typedAt, best, looksSecret, scoreOf } as const
