import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** The longest draft a suggestion reads: what the message box holds in one go. */
export const maxDraftLength = 100_000

/** One suggestion: the text after the caret, the source that offered it and how sure the ranking is (0–1). */
export const Suggestion = Schema.Struct({
  /** What Tab would insert at the caret, never the part already typed. */
  text: Schema.String,
  /** The source that offered it (`prompts`, `paths`, `skills`, `commands`, `words`, or a plugin's own). */
  source: Schema.String,
  score: Schema.Number,
})
export type Suggestion = typeof Suggestion.Type

export const composerSuggest = defineOperation({
  id: 'composer.suggest',
  kind: 'query',
  exposure: ['default', 'ui'],
  description:
    'The one suggestion the message box shows after the caret while a person types: the rest of a sentence they wrote before in this project, of a file path, a skill, a `/` command or a word of this thread. Null when nothing is clear enough, when the draft is empty (the empty message box has its own next-prompt suggestion), when the caret is not at the end of its line, or when the text looks like a secret. Local sources only: it spends no tokens. Read-only; it never sends anything.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread whose message box is typed in.' }),
    draft: Schema.String.check(Schema.isMaxLength(maxDraftLength)).annotate({ description: 'The whole text of the message box.' }),
    caret: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Where the caret stands in `draft`, in UTF-16 code units. Default: the end of the draft.',
    }),
  }),
  output: Schema.Struct({ suggestion: Schema.NullOr(Suggestion) }),
})

/** What one source offers: a whole text that starts like the typed part, and how recent and frequent it is. */
export const SuggestionCandidate = Schema.Struct({
  /** The whole text: a sentence the caller wrote, a path, `/name`, a word. `composer.suggest` keeps the part after what was typed. */
  text: Schema.String,
  /** `line` completes the current line from its start; `word` completes the word at the caret. */
  reach: Schema.Literals(['line', 'word']),
  source: Schema.String,
  /** When it was last written, epoch milliseconds; 0 when the source has no time (a path, a skill). */
  at: Schema.Number,
  /** How often the source saw it. */
  count: Schema.Int,
})
export type SuggestionCandidate = typeof SuggestionCandidate.Type

export const SuggestionQuery = Schema.Struct({
  thread: Schema.String,
  /** The thread's project; null for a thread with no folder. */
  project: Schema.NullOr(Schema.String),
  /** The current line up to the caret. */
  line: Schema.String,
  /** The word at the caret (no white space); empty when the caret follows a space. */
  word: Schema.String,
})
export type SuggestionQuery = typeof SuggestionQuery.Type

/**
 * The candidates every source adds for one query, as contributions: each source wraps this operation and appends what it
 * found, so a plugin adds a source without touching the ranking. Nobody calls it but `composer.suggest`.
 */
export const composerSuggestCandidates = defineOperation({
  id: 'composer.suggestCandidates',
  kind: 'query',
  description: 'The suggestion candidates the sources offer for the line and word at the caret, unranked. Read-only.',
  input: SuggestionQuery,
  output: Schema.Array(SuggestionCandidate),
})

const Switch = (description: string) => Schema.optionalKey(Schema.Boolean).annotate({ description, default: true })

/** `plugins.builtin.composer-suggest.config`; every field is optional. */
export const ComposerSuggestConfig = Schema.Struct({
  prompts: Switch('Offer the rest of a sentence you wrote before in this project. Default: on.'),
  paths: Switch('Offer the rest of a file path of the thread’s folder. Default: on.'),
  skills: Switch('Offer the rest of a skill name after `/`. Default: on.'),
  commands: Switch('Offer the rest of a `/` command. Default: on.'),
  words: Switch('Offer the rest of a long word already written in this thread. Default: on.'),
  minScore: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))).annotate({
    description: 'How sure a suggestion must be to show, from 0 to 1. Higher shows fewer. Default 0.35.',
    default: 0.35,
  }),
  maxLength: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 8, maximum: 400 }))).annotate({
    description: 'The most characters one suggestion adds (8–400). Default 80.',
    default: 80,
  }),
})
export type ComposerSuggestConfig = typeof ComposerSuggestConfig.Type

export const operations = [composerSuggest] as const
