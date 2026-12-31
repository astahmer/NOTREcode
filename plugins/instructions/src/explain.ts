import type { InstructionMatch, InstructionReason } from './contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Match } from 'effect'

/** Where a document was found, in the words the reason's tag asks for. */
const baseOf = (reason: InstructionReason): string =>
  Match.valueTags(reason, {
    GlobalRoot: global => `global instructions in ${global.root}`,
    Ancestor: ancestor => `project instructions in ${ancestor.directory}, on the way from the workspace root to ${ancestor.cwd}`,
    Nested: nested => `folder instructions in ${nested.directory}, for touched path ${nested.touched}`,
    Imported: imported => `imported by ${imported.by} (${TextKit.plural({ count: imported.depth, one: 'hop' })})`,
    NativeGlobal: native => `${native.harness}'s global rules, for ${native.model}`,
    Contributed: contributed => `added by the ${contributed.plugin} plugin`,
  })

/** One line saying why a document loaded, for `explain`-style views and agent-facing context headers. */
export const describeReason = (document: { readonly reason: InstructionReason; readonly matched?: InstructionMatch }): string => {
  const base = baseOf(document.reason)
  return document.matched === undefined ? base : `${base}; applyTo ${document.matched.pattern} matched ${document.matched.path}`
}
