import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { tracesGet, tracesList } from '../traces-contracts.ts'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The traces the local store kept, one row per top-level call: what it was, how long it took, how many spans it holds
 * and where it ran. `/errors` narrows to the traces with a failed span, in the store and before the limit, so a broken
 * turn older than the fifty rows the screen loads still shows; an answer that keeps nothing draws the fact it found — no
 * failed trace in the store — while a term the line does not know names the one it takes. `s` reads the picked trace and shows its span tree,
 * indented by depth. Identities and counts only, as the tracing plugin keeps them: a row never carries a payload.
 */

const Listed = Schema.Struct({
  traces: Schema.Array(
    Schema.Struct({
      traceId: Schema.String,
      name: Schema.String,
      operationId: Schema.NullOr(Schema.String),
      durationMs: Schema.Number,
      spans: Schema.Int,
      errors: Schema.Int,
      thread: Schema.NullOr(Schema.String),
      runId: Schema.NullOr(Schema.String),
    }),
  ),
})

const Tree = Schema.Struct({
  name: Schema.String,
  durationMs: Schema.Number,
  spans: Schema.Int,
  errors: Schema.Int,
  tree: Schema.Array(Schema.Struct({ indent: Schema.String, name: Schema.String, status: Schema.Literals(['ok', 'error']), durationMs: Schema.Number })),
})

const RowKey = Schema.Struct({ traceId: Schema.NullOr(Schema.String) })

const keyOf = (row: ScreenRow): string => {
  const { traceId } = ScreenSpecs.decode(RowKey, row.data)
  if (traceId === null) throw new Error('this row names no trace: `/errors` keeps the failed ones, and esc lists every trace')
  return traceId
}

/** Milliseconds under a second, seconds above it: a turn reads `1.24 s`, a store read reads `3.2 ms`. */
const place = (trace: { readonly thread: string | null; readonly runId: string | null }) =>
  trace.runId !== null ? `run ${trace.runId}` : trace.thread !== null ? `thread ${trace.thread}` : 'no thread'

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Listed, output).traces.map(trace => ({
    key: trace.traceId,
    label: `${trace.errors > 0 ? '✗' : '·'} ${trace.name}`,
    detail: `${TextKit.plural({ count: trace.spans, one: 'span' })} · ${TextKit.duration({ millis: trace.durationMs })} · ${place(trace)}`,
    data: { traceId: trace.traceId },
  }))

/** The one term `/` narrows by: a trace with a failed span. */
const FILTER_TERM = 'errors'

/** A term the screen does not know: the row names the one that works, so a typo never reads as "no failed trace". */
const UNSUPPORTED_TERM: ScreenRow = {
  key: 'nothing-narrowed',
  label: 'nothing matched:',
  detail: 'only `errors` narrows · esc shows all',
  data: { traceId: null },
}

/** The term the screen knows, with nothing to narrow to: the store kept no failed trace, which is not a typo. */
const NO_FAILURE: ScreenRow = {
  key: 'no-failure',
  label: 'no failed trace in the store',
  detail: 'every trace finished ok · esc shows all',
  data: { traceId: null },
}

/** The span tree: one line per span in depth-first order, its own duration and a mark on the failed ones. */
const treeText = (output: Schema.Json): string => {
  const detail = ScreenSpecs.decode(Tree, output)
  return [
    `${detail.name} · ${TextKit.plural({ count: detail.spans, one: 'span' })} · ${TextKit.duration({ millis: detail.durationMs })} · ${detail.errors === 0 ? 'ok' : TextKit.plural({ count: detail.errors, one: 'error' })}`,
    ...detail.tree.map(span => `${span.indent}${span.name}  ${TextKit.duration({ millis: span.durationMs })}${span.status === 'error' ? ' ✗' : ''}`),
  ].join('\n')
}

/**
 * The screen with its own state: the term the answer on screen was read for. `traces.list` answers traces, never the
 * term they were narrowed by, so the filter records what it asked on the screen that asked it — two views narrowed by
 * different terms therefore never read each other's. Every keystroke passes the line's query through `filter.input`
 * before its own answer can be drawn.
 */
export const makeTracesScreen = (): ScreenSpec => {
  let narrowedBy = ''

  /**
   * What the filter line asks for. `errors` narrows in the store, before the limit, so a broken turn older than the fifty
   * rows the screen loads still comes back. Any other term, a keystroke still being typed included, asks for the operation
   * no trace names: the store comes back empty and the row below names the term that works, rather than listing every
   * trace as if the query had matched it.
   */
  const filterInput = (query: string): Schema.Json => {
    const term = query.trim().toLowerCase()
    narrowedBy = term
    return term === FILTER_TERM ? { limit: 50, errors: true } : { limit: 50, operation: '' }
  }

  /** The rows a narrowed read draws: the same rows as the load, or the one row that says why there are none. */
  const narrowedRows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
    const narrowed = rows(output)
    if (narrowed.length > 0) return narrowed
    return [narrowedBy === FILTER_TERM ? NO_FAILURE : UNSUPPORTED_TERM]
  }

  /** The stored traces, newest first, and the span tree of the picked one on `s`. */
  return {
    id: 'traces',
    title: 'Traces',
    slash: 'traces',
    load: { operation: tracesList.id, input: () => ({ limit: 50 }) },
    filter: { operation: tracesList.id, input: filterInput, rows: narrowedRows },
    // A local install runs the same plugins as `notre`, so the screen is offered and says what to turn on; a remote one
    // shows it only while it exposes the read (stored spans are an admin read).
    when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === tracesList.id),
    rows,
    actions: [
      {
        key: 's',
        label: 'Spans',
        operation: tracesGet.id,
        input: row => ({ traceId: keyOf(row) }),
        confirm: false,
        after: 'result',
        format: treeText,
      },
    ],
  }
}

export default makeTracesScreen()
