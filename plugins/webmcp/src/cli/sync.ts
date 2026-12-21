import { Caller, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { SyncSnapshot } from '@notrecode/transport/sync-snapshot'
import { Effect, Schema } from 'effect'
import { syncStatusTool } from '../bridge.ts'
import { pageCallOp } from '../contracts.ts'

const decodeSnapshot = Schema.decodeUnknownEffect(SyncSnapshot)

/** One line per live key: subscribers, streams, revision, bytes/min and what last invalidated it. */
export const syncStatusLines = (snapshot: SyncSnapshot): ReadonlyArray<string> => [
  `${snapshot.keys.length} keys, generation ${snapshot.generation ?? '-'}`,
  ...snapshot.keys.map(key =>
    [
      key.operation,
      JSON.stringify(key.input),
      `subs=${key.subscribers}`,
      `streams=${key.streams}${key.lingering ? ' lingering' : ''}`,
      `answer=${key.answer ?? '-'}`,
      `gen=${key.generation ?? '-'}`,
      `rev=${key.revision}`,
      `bytes/min=${key.bytesPerMinute}`,
      `invalidated=${key.lastInvalidation === null ? '-' : `${new Date(key.lastInvalidation.at).toISOString()} by ${key.lastInvalidation.by}`}`,
    ].join('\t'),
  ),
]

/** `notre sync status`: the transport keys the paired tab holds live, read from its own client through `page.call`. */
const status = Effect.fn('sync status')(function* (pairing: string | undefined) {
  const caller = yield* Caller
  const out = yield* Output
  if (!caller.remote)
    return yield* Effect.fail(failure('Sync status reads a paired tab and needs an authenticated server connection.', 'Pass --remote (or --server).'))
  const result = yield* caller.invoke(pageCallOp, pairing === undefined ? { tool: syncStatusTool } : { pairing, tool: syncStatusTool })
  const snapshot = yield* decodeSnapshot(result.structuredContent).pipe(
    Effect.mapError(error => failure(`The tab answered no sync snapshot: ${error.message}`, 'Reload the tab so it registers page.syncStatus.')),
  )
  yield* render(
    snapshot,
    Effect.forEach(syncStatusLines(snapshot), line => out.line(line), { discard: true }),
  )
})

export const syncStatusCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    pairing: Schema.optionalKey(
      Schema.String.annotate({ description: 'Pairing id of the tab (`notre webmcp pairings` lists yours); omit it when one tab is paired.' }),
    ),
  }),
  run: ({ flags }) => status(flags.pairing),
})
