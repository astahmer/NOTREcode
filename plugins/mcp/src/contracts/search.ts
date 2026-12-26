import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ToolsListInput } from '@notrecode/runtime-contracts/exposure'

/** `tools.search`: the one tool-discovery contract the browser SDK calls, kept apart so its bundle skips the rest. */

export const ToolMatch = Schema.Struct({
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  /** The first sentence of the description, at most 160 characters. */
  description: Schema.String,
})
export type ToolMatch = typeof ToolMatch.Type

export const ToolsSearchInput = Schema.Struct({
  ...ToolsListInput.fields,
  /** Words describing the capability (BM25 over ids and descriptions), `/regex/`, or `select:id,id` for exact ids. */
  query: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
})
export type ToolsSearchInput = typeof ToolsSearchInput.Type

/** A `/regex/` query that cannot run: which part, and what to write instead. */
export class ToolSearchRefused extends Schema.TaggedError<ToolSearchRefused>()('ToolSearchRefused', { message: Schema.String, hint: Schema.String }) {}

export const toolsSearch = defineOperation({
  id: 'tools.search',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Finds tools by what they do: words (ranked over tool ids and descriptions), `/regex/`, or `select:id,id`. Returns ids and short descriptions, best first; an agent gets the full schemas of the matches on its next step and can call them. Use it before saying a capability is missing.',
  input: ToolsSearchInput,
  output: Schema.Struct({ tools: Schema.Array(ToolMatch), searched: Schema.Int, nextCursor: Schema.optionalKey(Schema.String) }),
  error: ToolSearchRefused,
})
