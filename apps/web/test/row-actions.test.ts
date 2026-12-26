import { describe, expect, it } from '@effect/vitest'
import { backlogClaim, backlogComment, backlogDone, backlogGet, backlogMove, backlogRelease, backlogStart, backlogUpdate } from '@notrecode/backlog/contracts'
import { backlogItemRowKind } from '@notrecode/backlog/ui-metadata'
import { inboxGet } from '@notrecode/inbox/contracts'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { pluginsConfigure, pluginsInfo, pluginsPermissions, pluginsRemove, pluginsUpdate } from '@notrecode/plugin-manager/contracts'
import { pluginRowKind } from '@notrecode/plugin-manager/ui-metadata'
import { runsCancel, runsFork, runsGet, runsPause, runsResume, runsRetry, runsTimeline } from '@notrecode/runs/contracts'
import { pluginsDisable, pluginsEnable } from '@notrecode/runtime/plugin-switch-contracts'
import { runRowKind } from '@notrecode/runs/ui-metadata'
import { threadsArchive, threadsDiff, threadsExport, threadsFork, threadsRename, threadsSetProject, threadsUnarchive } from '@notrecode/threads/contracts'
import { threadRowKind } from '@notrecode/threads/ui-metadata'
import { Schema } from 'effect'
import type { PaletteTool } from '../src/web/views/palette-tools.ts'
import { PaletteRows } from '../src/web/views/palette-rows.ts'
import { rowActions } from '../src/web/views/row-actions.ts'

/**
 * A row's action panel (Mod+. on a focused row, ⌘K's first group): each kind's curated `rowActions`, kept to the real
 * operation contracts as `tools.list` describes them, that take the row's id.
 */

const toJson = Schema.decodeUnknownSync(Schema.Json)

/** One operation as `tools.list` lists it: its input as the JSON Schema `notre ops describe` prints. */
const described = (operation: AnyOperation): PaletteTool => {
  const document = Schema.toJsonSchemaDocument(operation.input)
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  return {
    operation: operation.id,
    kind: operation.kind === 'query' ? 'query' : 'mutation',
    description: operation.description ?? operation.id,
    readOnly: operation.kind === 'query',
    destructive: false,
    inputSchema: toJson({ ...document.schema, ...definitions }),
    outputSchema: {},
  }
}

const tools = [threadsRename, inboxGet, runsRetry, threadsFork, backlogMove, pluginsUpdate, runsCancel, backlogGet, threadsArchive, pluginsInfo].map(described)

describe('row actions', () => {
  it('a thread row lists the curated actions in their order, each by the field its own input names the thread', () => {
    expect(rowActions({ kind: threadRowKind, tools })).toEqual([
      { operation: 'threads.archive', field: 'thread', complete: true, readOnly: false },
      { operation: 'threads.fork', field: 'threadId', complete: true, readOnly: false },
      // Rename needs a title too: the form opens with the thread filled and asks for the rest.
      { operation: 'threads.rename', field: 'thread', complete: false, readOnly: false },
    ])
  })

  it('a run row lists its curated actions in their order', () => {
    expect(rowActions({ kind: runRowKind, tools }).map(action => action.operation)).toEqual(['runs.cancel', 'runs.retry'])
  })

  it('an operation that takes the id but is not on the curated list is not an action', () => {
    // `inbox.get` takes a required `id` like `backlog.get`: only the backlog's own list names it.
    expect(rowActions({ kind: backlogItemRowKind, tools }).map(action => action.operation)).toEqual(['backlog.get', 'backlog.move'])
    // `plugins.update` names a plugin only optionally (no id updates them all): not an action on one plugin, even listed.
    expect(rowActions({ kind: { ...pluginRowKind, rowActions: ['plugins.info', 'plugins.update'] }, tools }).map(action => action.operation)).toEqual([
      'plugins.info',
    ])
    expect(rowActions({ kind: { ...threadRowKind, rowActions: ['threads.fork'] }, tools }).map(action => action.operation)).toEqual(['threads.fork'])
  })

  it('a kind lists at most eight actions, and every declared kind keeps to that', () => {
    const decode = Schema.decodeUnknownExit(UiContribution)
    for (const kind of [threadRowKind, runRowKind, backlogItemRowKind, pluginRowKind]) expect(decode(kind)._tag).toBe('Success')
    const nine = Array.from({ length: 9 }, (_, index) => `threads.op${String(index)}`)
    expect(decode({ ...threadRowKind, rowActions: nine })._tag).toBe('Failure')
  })

  it('every curated action of every kind takes that row: none is listed and never shown', () => {
    const every = [
      threadsArchive,
      threadsFork,
      threadsRename,
      threadsUnarchive,
      threadsExport,
      threadsSetProject,
      threadsDiff,
      runsCancel,
      runsRetry,
      runsPause,
      runsResume,
      runsGet,
      runsTimeline,
      runsFork,
      backlogGet,
      backlogClaim,
      backlogStart,
      backlogDone,
      backlogMove,
      backlogComment,
      backlogUpdate,
      backlogRelease,
      pluginsInfo,
      pluginsDisable,
      pluginsEnable,
      pluginsConfigure,
      pluginsUpdate,
      pluginsPermissions,
      pluginsRemove,
    ]
      .map(described)
      .concat([
        {
          operation: 'threads.generateTitle',
          kind: 'mutation',
          description: 'Generate a new title for a thread.',
          readOnly: false,
          destructive: false,
          inputSchema: toJson({
            type: 'object',
            properties: { thread: { type: 'string' } },
            required: ['thread'],
            additionalProperties: false,
          }),
          outputSchema: {},
        } satisfies PaletteTool,
      ])
    for (const kind of [threadRowKind, runRowKind, backlogItemRowKind, pluginRowKind])
      expect(
        rowActions({ kind, tools: every }).map(action => action.operation),
        kind.kind,
      ).toEqual(kind.rowActions)
  })

  it("under the row's own heading an action reads as its verb, not its plugin's name again", () => {
    const rows = PaletteRows.objectRows({ kind: threadRowKind, object: { kind: 'thread', id: 't1', label: 'Fix login' }, tools })
    // Council r3: destructive last, never preselected, and a page of verbs is one line each.
    expect(rows.map(row => [row.group, row.label])).toEqual([
      ['Thread: Fix login', 'Fork'],
      ['Thread: Fix login', 'Rename'],
      ['Thread: Fix login', 'Archive'],
    ])
    expect(rows.at(-1)?.keywords).toContain('archive')
    expect(rows.every(row => row.description === '')).toBe(true)
  })

  it('a kind no exposed operation takes has no actions', () => {
    expect(rowActions({ kind: { ...threadRowKind, fields: ['sessionId'] }, tools })).toEqual([])
  })
})
