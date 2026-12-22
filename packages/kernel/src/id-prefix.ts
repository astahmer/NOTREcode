import { Effect } from 'effect'
import { Base64Url } from 'effect/encoding'

/** The shortest prefix an id-taking command accepts: the first characters a list's `head:8` render prints. */
export const minIdPrefix = 8

/**
 * A fresh id, minted from `bytes` behind what it names (`shr_`, `drp_`): the id a list prints and a person pastes back
 * into a command. The prefix is what makes that paste work — base64url alone starts with `-` one time in 64
 * (`-BM7pcM4…`), and every CLI reads a leading `-` as a flag and refuses the command.
 */
export const mintId = (prefix: string, bytes: Uint8Array): string => {
  const id = `${prefix}${Base64Url.encode(bytes)}`
  if (!/^[0-9A-Za-z_]/u.test(id)) throw new Error(`an id cannot start with a flag: prefix it with what it names (got '${id.slice(0, 8)}…')`)

  return id
}

/** What an id, or the prefix of one, names among the ids a store holds. */
export type IdPrefixResolution =
  | { readonly _tag: 'Found'; readonly id: string }
  | { readonly _tag: 'TooShort'; readonly prefix: string }
  | { readonly _tag: 'Ambiguous'; readonly prefix: string; readonly candidates: ReadonlyArray<string> }
  | { readonly _tag: 'None'; readonly prefix: string }

/**
 * Resolves one id from what a person can copy out of a list: the full id, or any unique prefix of at least
 * `minIdPrefix` characters. `candidates` is the caller's own query (`WHERE id >= prefix AND id < prefix + '\uffff'`),
 * given the trimmed prefix, so a store lookup stays in its plugin; the helper only decides, and it filters the answer
 * itself so a looser query (a case-insensitive `LIKE`, a wildcard) can never widen what a caller typed.
 *
 * It decides over the ids the query names, not over the rows it returned: a store that reaches one id twice (two
 * joins onto the same row) answered with that id twice, and that is one id, not two.
 */
export const resolveIdPrefix = Effect.fn('id prefix resolve')(function* <E>(options: {
  readonly raw: string
  readonly candidates: (prefix: string) => Effect.Effect<ReadonlyArray<string>, E>
}): Effect.fn.Return<IdPrefixResolution, E> {
  const prefix = options.raw.trim()
  const matching = prefix === '' ? [] : [...new Set((yield* options.candidates(prefix)).filter(id => id.startsWith(prefix)))]

  const exact = matching.find(id => id === prefix)
  if (exact !== undefined) return { _tag: 'Found', id: exact }
  if (prefix.length < minIdPrefix) return { _tag: 'TooShort', prefix }
  const [only] = matching
  if (only === undefined) return { _tag: 'None', prefix }
  if (matching.length > 1) return { _tag: 'Ambiguous', prefix, candidates: matching }
  return { _tag: 'Found', id: only }
})
