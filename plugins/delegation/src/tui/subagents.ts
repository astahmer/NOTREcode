import { type ScreenRow, type ScreenRowsContext, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { agentChildren, ChildStatus } from '../contracts.ts'
import { SubagentLabels } from '../ui/subagent-labels.ts'

/**
 * The open thread's subagents (`agent.children`) in the TUI: one row per child the coordinator delegated to, with the
 * task it was given, the agent that ran it, the state its run reached and, once it settled, what it reported back
 * (`delegation.report` posts that same answer into the coordinator's thread). Enter opens a child's thread — the command
 * a sidebar row's own Enter runs (`tui.thread.select`) — and `r` reads the children again, so a row that was running
 * when the screen opened shows its outcome without leaving the screen.
 *
 * A read, not a control: stopping a child is a person's decision and the TUI keeps it out of a list's keys.
 */

/** One row's own data: the child its Enter opens, and the coordinator a re-read asks about. */
const RowKey = Schema.Struct({ threadId: Schema.String, parentThreadId: Schema.String })

/**
 * What the row that stands where no child is says, and what a key on it answers: the operation that fills the screen,
 * first, because a 78-column row cuts everything after it.
 */
const NOTHING_DELEGATED = 'an agent starts one with agent.delegate; `notre tool agent.delegate` runs it too'

const keyOf = (row: ScreenRow) => {
  if (row.key === 'nothing-delegated') throw new Error(`nothing to read again yet: ${NOTHING_DELEGATED}`)
  return ScreenSpecs.decode(RowKey, row.data)
}

/** The mark a run state gets, so a settled child reads at a glance; a state this build does not know keeps a neutral one. */
const marks = new Map([
  ['queued', '○'],
  ['running', '◐'],
  ['waitingApproval', '⏸'],
  ['waiting', '⏸'],
  ['paused', '⏸'],
  ['completed', '✓'],
  ['failed', '✗'],
  ['cancelled', '✗'],
])

const markOf = (state: string): string => marks.get(state) ?? '·'

/** How much of a task or a report one row shows: an index of children, never a transcript. */
const lineLimit = 120

const oneLine = (text: string, max: number): string => {
  const flat = text.replaceAll(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`
}

/** What the row says under its title: its run state, its agent, whether it reported, and the answer it reported. */
const facts = (child: ChildStatus, now: number | undefined): string =>
  [
    child.state,
    child.agent ?? 'no agent named',
    child.reported ? 'reported' : 'not reported',
    child.depth > 1 ? `depth ${child.depth}` : '',
    now === undefined ? '' : SubagentLabels.left(child, now),
    child.reported && child.result !== null ? `↩ ${oneLine(child.result, lineLimit)}` : oneLine(child.task, lineLimit),
  ]
    .filter(entry => entry !== '')
    .join(' · ')

/** One row per child, oldest first, or the one row that says how a child is started. */
const rows = (output: Schema.Json, _also?: Schema.Json, context?: ScreenRowsContext): ReadonlyArray<ScreenRow> => {
  const children = ScreenSpecs.decode(Schema.Array(ChildStatus), output)
  if (children.length === 0) return [{ key: 'nothing-delegated', label: '○ no subagent yet', detail: NOTHING_DELEGATED, section: 'children', data: {} }]
  return children.map(child => ({
    key: `child:${child.runId}`,
    label: `${markOf(child.state)} ${child.title}`,
    detail: facts(child, context?.now),
    section: 'children',
    data: { threadId: child.threadId, parentThreadId: child.parentThreadId },
  }))
}

/** The thread a child row names, which Enter opens; the row standing where no child is names none. */
const openOf = (row: ScreenRow): string | null => (row.key === 'nothing-delegated' ? null : keyOf(row).threadId)

/** The subagents of the open thread: their states, what they reported, and the thread each one opens. */
const subagentsScreen: ScreenSpec = {
  id: 'subagents',
  title: 'Subagents',
  slash: 'subagents',
  load: { operation: agentChildren.id, input: context => ({ threadId: context.thread ?? '', limit: 500 }) },
  rows,
  actions: [
    {
      key: 'r',
      label: 'Read the subagents again',
      operation: agentChildren.id,
      // The coordinator's thread, as the row knew it: a child row names its own parent, so a re-read never drifts to the
      // thread the reader happened to open meanwhile.
      input: row => ({ threadId: keyOf(row).parentThreadId, limit: 500 }),
      confirm: false,
      after: 'reload',
    },
  ],
  open: openOf,
}

/** The `./tui/subagents` module `notrecode.tui` declares: the TUI loads it the first time `/subagents` opens. */
export default subagentsScreen
