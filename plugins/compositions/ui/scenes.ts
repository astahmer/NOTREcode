import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { OperationRow } from '../src/operations-view.ts'

/**
 * The Operations panel's scenes (`plugins/compositions/src/ui/operations.ts`): a registry with nothing in it, the read in
 * flight, a read that failed, and the registry a person meets — namespaces of queries, mutations and streams, one
 * operation other plugins extend, one nobody implements and one seam whose provider is off — on a desktop and a phone.
 * `operations.explain` answers the extended operation's plan, so opening its row draws a real plan.
 */

const row = (id: string, over: Partial<OperationRow> = {}) => ({
  id,
  kind: 'query',
  description: `${id}`,
  implementedBy: 'core',
  contributions: 1,
  direct: true,
  unresolved: null,
  approval: false,
  seam: false,
  ...over,
})

const operations = [
  row('threads.list', { description: 'Lists the threads of this installation, newest first.', implementedBy: 'threads/store' }),
  row('threads.create', {
    kind: 'mutation',
    description: 'Creates a thread in a project.',
    implementedBy: 'threads/store',
    contributions: 4,
    direct: false,
  }),
  row('runs.watch', { kind: 'stream', description: 'Streams a run’s events as they happen.', implementedBy: 'runs/events' }),
  row('accounts.add', { kind: 'mutation', description: 'Adds an AI account through its provider’s official CLI.', implementedBy: 'ai-accounts/cli' }),
  row('ghost.op', { description: 'An operation whose plugin is half loaded.', implementedBy: null, unresolved: 'no implementation of ghost.op applies' }),
  row('secrets.backend.get', {
    description: 'Reads one secret from the enabled backend.',
    implementedBy: null,
    contributions: 0,
    direct: false,
    unresolved: 'no implementation of secrets.backend.get applies',
    seam: true,
  }),
]

const plan = {
  operationId: 'threads.create',
  generation: 12,
  planHash: '5c1e90ab',
  direct: false,
  steps: [
    {
      contribution: 'members/admit-agent',
      plugin: 'members',
      phase: 'admit',
      scope: 'global',
      placedBy: ['unordered: verdicts combine as Deny > Ask > Defer > Allow'],
    },
    { contribution: 'trace/timing', plugin: 'trace', phase: 'around', scope: 'global', placedBy: ['band:outer'] },
    { contribution: 'threads/store', plugin: 'threads', phase: 'impl', scope: 'global', placedBy: ['winner'] },
    { contribution: 'thread-titles/name-it', plugin: 'thread-titles', phase: 'finalize', scope: 'global', placedBy: ['band:default'] },
  ],
  impl: { winner: 'threads/store', shadowed: [{ contribution: 'legacy/store', lostBecause: 'lower authority' }] },
  skipped: [{ contribution: 'remote/forward', why: 'scope: remote callers only' }],
}

const listed = (rows: ReadonlyArray<ReturnType<typeof row>>) => ({ ok: true as const, output: { generation: 12, operations: rows } })
const explained = { operation: 'operations.explain', reply: { ok: true as const, output: plan } }

export default defineScenes({
  plugin: 'compositions',
  scenes: [
    {
      id: 'compositions-operations-empty',
      label: 'A registry with no operation in it',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'operations.list', reply: listed([]) }],
    },
    { id: 'compositions-operations-loading', label: 'Reading the registry', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'compositions-operations-error',
      label: 'The registry could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'operations.list', reply: { ok: false, error: 'Disconnected: the server stopped answering' } }],
    },
    {
      id: 'compositions-operations-populated',
      label: 'Namespaces with an extended, an unresolved and an unprovided operation',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'operations.list', reply: listed(operations) }, explained],
    },
    {
      id: 'compositions-operations-phone',
      label: 'The registry on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'operations.list', reply: listed(operations) }, explained],
    },
  ],
})
