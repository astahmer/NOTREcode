import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { Effect, Schema } from 'effect'
import { contractValue } from './contract-value.ts'

/**
 * Every exposed operation as a palette action (golden rule 3): `tools.list` is read when the palette opens, each tool is
 * a row, choosing one opens a form generated from its input JSON Schema (the same field derivation the CLI's generated
 * flags use), and the result is shown with the exposure's `render` spec, the text `notre <group> <verb>` prints. The
 * form, the call and the rendering live in `palette-tools-body.ts`, loaded with the first open.
 */

export const PaletteTool = contractValue<ToolDescriptor>('ToolDescriptor')
export type PaletteTool = ToolDescriptor

/**
 * The form of the tool being filled in: the input built so far (what a switch, a select or a picker set), the text typed
 * in a field and not yet read (by its path, `due/day`), the destructive confirmation, and the field a step-by-step form
 * asks now.
 */
export const ToolForm = Schema.Struct({
  operation: Schema.String,
  value: Schema.Record(Schema.String, Schema.Json),
  drafts: Schema.Record(Schema.String, Schema.String),
  confirmed: Schema.Boolean,
  error: Schema.String,
  step: Schema.Number,
})
export type ToolForm = typeof ToolForm.Type

export const ToolResult = Schema.Struct({
  operation: Schema.String,
  lines: Schema.Array(Schema.Struct({ status: Schema.Boolean, text: Schema.String })),
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.String)),
})
export type ToolResult = typeof ToolResult.Type

type PaletteToolsChunk = typeof import('./palette-tools-body.ts')
type PaletteToolsBody = PaletteToolsChunk['PaletteTools']

let loaded: PaletteToolsBody | undefined

/** The body from `load`, kept once it arrived. */
export const loadPaletteToolsFrom = (load: () => Promise<PaletteToolsChunk>) =>
  Effect.suspend(() =>
    loaded === undefined
      ? loadChunk(load).pipe(
          Effect.map(chunk => chunk.PaletteTools),
          Effect.tap(body => Effect.sync(() => (loaded = body))),
        )
      : Effect.succeed(loaded),
  )

/**
 * Fetches the form and render code once; the palette asks for it with every open, next to `tools.list`, so a row can
 * only be chosen once it is here.
 */
export const loadPaletteTools = loadPaletteToolsFrom(() => import('./palette-tools-body.ts'))

/** The form and render code if a palette open fetched it already. */
export const loadedPaletteTools = (): PaletteToolsBody | undefined => loaded
