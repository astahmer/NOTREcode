import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** `plugins.builtin.memory.config`: what the memory plugin reads at setup, and what Settings › Memory configures. */
export const MemoryConfig = Schema.Struct({
  /**
   * `auto` (default) indexes notes with SQLite FTS5 when the build has it and falls back to LIKE + simple scoring;
   * `like` always takes the fallback, which tests use to prove both paths behave the same way.
   */
  search: Schema.optionalKey(Schema.Literals(['auto', 'like'])).annotate({
    description:
      'How `memory.search` indexes notes: `auto` (default) uses SQLite FTS5 when the build has it and falls back to LIKE + simple scoring; `like` always takes the fallback.',
  }),
  /**
   * `off` (default) returns the retrieval order. `decide` asks a judge — the `decide.ask` seam, by operation id — whether
   * each of the top hits is relevant to the query, and puts the ones it passed first. A hit the judge abstains on keeps
   * retrieval order, and nothing is ever dropped. It spends one judge call per hit per search, so it stays off until a
   * measurement shows it pays.
   */
  rerank: Schema.optionalKey(Schema.Literals(['off', 'decide'])).annotate({
    description:
      '`off` (default) returns the retrieval order; `decide` asks a judge (`decide.ask`) whether each of the top ten hits is relevant and puts the ones it passed first. Spends one judge call per hit per search.',
  }),
  /**
   * `off` (default) saves a note and suggests nothing. `decide` asks a judge — the same `decide.ask` seam, by operation
   * id — whether the new note contradicts and replaces each of the three closest older notes, and records the ones it
   * named as `supersedes` on the new note; `memory.list` and `memory.search` show them. Nothing is ever deleted for the
   * user: a person archives an old note or applies a proposal. It spends up to three judge calls per note saved, so it
   * stays off until a measurement shows it pays.
   */
  supersedeAdvice: Schema.optionalKey(Schema.Literals(['off', 'decide'])).annotate({
    description:
      '`off` (default) saves a note and suggests nothing; `decide` asks a judge (`decide.ask`) whether the new note contradicts and replaces each of the three closest older notes and records them as `supersedes`. Spends up to three judge calls per note saved.',
  }),
  /**
   * `off` (default) runs only the deterministic repository and duplicate check. `decide` asks a judge — the same
   * `decide.ask` seam, by operation id — whether each residue note is still accurate and useful as guidance, within
   * `purifyMaxBytes`. Nothing runs on its own: the model pass spends one judge call per residue note and stays off
   * until a measurement shows it pays.
   */
  purifyModel: Schema.optionalKey(Schema.Literals(['off', 'decide'])).annotate({
    description:
      '`off` (default) runs only the deterministic repository and duplicate check; `decide` asks a judge (`decide.ask`) whether each residue note is still accurate and useful, within `purifyMaxBytes`. Spends one judge call per residue note.',
  }),
  /**
   * The redacted bytes of residue notes one purify model pass may send. No default: without it the pass refuses rather
   * than spending without a cap set in config.
   */
  purifyMaxBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'The redacted bytes of residue notes one purify model pass may send; unset means the pass refuses rather than spending without a cap. No default.',
  }),
  /** The model route the purify model pass asks `decide.ask` with; unset means `decide.ask`’s default route. */
  purifyModelName: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty()).annotate({
      [settingKindKey]: 'model',
      description: 'The model route the purify model pass asks `decide.ask` with; unset means `decide.ask`’s default route.',
    }),
  ),
  /** Extra literal secrets to redact on top of the ported credential shapes; short literals are ignored. */
  redactLiterals: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Extra literal secrets to redact from notes, on top of the ported credential shapes; short literals are ignored.',
  }),
})
export type MemoryOptions = typeof MemoryConfig.Type
