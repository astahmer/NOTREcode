import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { WorkstreamBoard } from '../src/board.ts'
import type { BoardRow, BoardView } from '../src/contracts.ts'
import { WorkstreamHeadline } from '../src/headline.ts'
import type { SourceRow, WorkRows, WorkSource } from '../src/sources.ts'

/**
 * The Workstreams panel (`plugins/workstream/src/ui/work.ts`): no work file yet, the read in flight, a repository jj cannot read,
 * and two projects' items and asks across the five stages with one ask waiting for the person's close and one for a
 * decision, on a desktop and on a phone; then the same rows joined with the backlog's, whose shared tasks could not be read.
 */

const at = 1_796_490_000_000
const hour = 3_600_000

const row = (over: Partial<Omit<BoardRow, 'title' | 'label' | 'note'>> & Pick<BoardRow, 'id' | 'text' | 'stage' | 'stageText' | 'mark'>): BoardRow => ({
  key: `/dev/notrecode:${over.id}`,
  project: '/dev/notrecode',
  kind: 'item',
  state: 'open',
  workstream: { id: 'ws000001', title: 'Files panel' },
  plan: { id: 'pn000001', title: 'Highlighting' },
  threads: [],
  commits: [],
  writtenAt: null,
  attention: null,
  questions: [],
  waitingQuestions: [],
  next: null,
  command: null,
  stalled: null,
  queue: null,
  path: 'plans/work/files-highlight.md',
  line: 9,
  ...WorkstreamHeadline.of(over.text),
  ...over,
})

const rows: ReadonlyArray<BoardRow> = [
  row({ id: 'tm000003', text: 'A minimap beside the scrollbar', stage: 'queued', stageText: 'Queued', mark: 'idle' }),
  row({
    id: 'tm000004',
    text: 'Sticky scroll headers',
    stage: 'in-progress',
    stageText: 'In progress',
    mark: 'running',
    threads: [{ id: 't-1', title: 'Sticky scroll headers' }],
  }),
  row({
    id: 'ak000002',
    kind: 'ask',
    text: 'Diffs: a folder tree or a flat list',
    stage: 'in-progress',
    stageText: 'In progress · needs your decision',
    mark: 'running',
    state: 'answered',
    workstream: { id: 'ws000003', title: 'Asks' },
    plan: null,
    attention: { action: 'decide' },
    next: 'decide',
    command: 'notre workstream asks decide ak000002 --words "…" --apply',
  }),
  row({
    id: 'tm000002',
    text: 'Wrap long lines',
    stage: 'built',
    stageText: 'Built · #2 to land',
    mark: 'waiting',
    commits: [{ id: 'bbbbbbbb1111', onTrunk: false, at: at - 30 * hour }],
    queue: { position: 2, status: 'queued' },
    stalled: { kind: 'built-not-landed', since: at - 30 * hour },
  }),
  row({
    id: 'ak000001',
    kind: 'ask',
    text: 'Reveal a file in Finder from its row',
    stage: 'landed',
    stageText: 'Landed',
    mark: 'done',
    state: 'landed',
    workstream: { id: 'ws000003', title: 'Asks' },
    plan: null,
    commits: [{ id: 'cccccccc1111', onTrunk: true, at: at - 50 * hour }],
  }),
  row({
    id: 'tm000001',
    text: 'Highlighted lines stay lit while you scroll',
    stage: 'landed',
    stageText: 'Landed',
    mark: 'done',
    state: 'done',
    commits: [{ id: 'aaaaaaaa1111', onTrunk: true, at: at - 80 * hour }],
  }),
  row({
    id: 'ak000005',
    key: '/dev/site:ak000005',
    project: '/dev/site',
    kind: 'ask',
    text: 'Remove the sound when a run finishes',
    stage: 'closed',
    stageText: 'Closed',
    mark: 'idle',
    state: 'declined',
    workstream: { id: 'ws000009', title: 'Asks' },
    plan: null,
  }),
]

const populated: BoardView = {
  projects: [
    { root: '/dev/notrecode', name: 'NOTREcode', repository: 'acme/NOTREcode', error: null, commits: 'current' },
    { root: '/dev/site', name: 'site', repository: null, error: null, commits: 'current' },
  ],
  threads: [],
  rows,
  groups: WorkstreamBoard.groups(rows),
  changelog: [
    {
      project: '/dev/notrecode',
      commit: 'aaaaaaaa1111',
      title: 'feat(files): keep highlighted lines lit',
      area: 'Files',
      at: at - 30 * hour,
      lines: ['Highlighted lines stay lit while you scroll'],
    },
    {
      project: '/dev/notrecode',
      commit: 'cccccccc1111',
      title: 'feat(files): reveal a file in Finder',
      area: 'Files',
      at: at - 30 * hour - 1,
      lines: ['Reveal a file in Finder from its row', "Copy a file's path"],
    },
    {
      project: '/dev/notrecode',
      commit: 'eeeeeeee1111',
      title: 'feat(composer): keep pictures with the draft',
      area: 'Composer',
      at: at - 30 * hour - 2,
      lines: ['Paste pictures into a prompt, then send the words and pictures together.'],
    },
  ],
  counts: { queued: 1, inProgress: 2, built: 1, landed: 2, closed: 1, needsYou: 2 },
  since: at - 7 * 24 * hour,
}

const empty: BoardView = {
  projects: [{ root: '/dev/notrecode', name: 'NOTREcode', repository: 'acme/NOTREcode', error: null, commits: 'current' }],
  threads: [],
  rows: [],
  groups: [],
  changelog: [],
  counts: { queued: 0, inProgress: 0, built: 0, landed: 0, closed: 0, needsYou: 0 },
  since: at - 7 * 24 * hour,
}

const sourcesAre = (output: ReadonlyArray<WorkSource>) => ({ operation: 'workstream.sources', reply: { ok: true as const, output } })
/** The board alone: no other plugin adds rows, so the list reads by stage. */
const board = (output: BoardView) => [sourcesAre([]), { operation: 'workstream.board', reply: { ok: true as const, output } }]

const card = (over: Pick<SourceRow, 'id' | 'title' | 'state' | 'word' | 'at'> & Partial<SourceRow>): WorkRows['rows'][number] => ({
  ref: `b:${over.id}`,
  attention: null,
  owner: null,
  open: { kind: 'backlog.board', params: { item: over.id } },
  ...over,
  source: 'backlog',
  lines: [],
})

const cards: WorkRows = {
  sources: [{ id: 'backlog', title: 'Backlog', state: 'complete', reason: '' }],
  rows: [
    card({ id: 'k3f9', title: 'Pasted pictures lose their order', state: 'active', word: 'Doing', owner: 'Mona', at: at - hour }),
    card({ id: 'p2x1', title: 'Rename the export button', state: 'review', word: 'Review', attention: 'Needs your review', at: at - 3 * hour }),
    card({ id: 'w7d4', title: 'Draw the empty search state', state: 'to-do', word: 'To do', at: at - 26 * hour }),
  ],
  unplaced: [],
}

const unread: WorkRows = {
  sources: [{ id: 'task-collab', title: 'Shared tasks', state: 'failed', reason: 'Could not read Shared tasks. Try again.' }],
  rows: [],
  unplaced: [],
}

const rowsOf = (source: string, output: WorkRows) => ({ operation: 'workstream.rows', input: { source }, reply: { ok: true as const, output } })

const joined = [
  sourcesAre([
    { id: 'backlog', title: 'Backlog', icon: 'kanban', watch: null },
    { id: 'task-collab', title: 'Shared tasks', icon: 'users', watch: null },
  ]),
  rowsOf('backlog', cards),
  rowsOf('task-collab', unread),
  ...board(populated).slice(1),
]

export default defineScenes({
  plugin: 'workstream',
  scenes: [
    { id: 'workstream-work-empty', label: 'No work file lists an item or an ask yet', state: 'empty', viewport: 'desktop', fixtures: board(empty) },
    { id: 'workstream-work-loading', label: 'The board is still being read', state: 'loading', viewport: 'desktop', fixtures: [sourcesAre([])] },
    {
      id: 'workstream-work-error',
      label: 'The repository could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [sourcesAre([]), { operation: 'workstream.board', reply: { ok: false, error: 'WorkstreamFailure: jj could not run' } }],
    },
    {
      id: 'workstream-work-populated',
      label: 'Two projects across the five stages, two asks waiting for the person',
      state: 'populated',
      viewport: 'desktop',
      fixtures: board(populated),
    },
    { id: 'workstream-work-phone', label: 'The same work on a phone', state: 'phone', viewport: 'phone', fixtures: board(populated) },
    {
      id: 'workstream-work-joined',
      label: 'The backlog’s items among the work files’ and asks, by state; shared tasks could not be read',
      state: 'populated',
      viewport: 'desktop',
      fixtures: joined,
    },
    { id: 'workstream-work-joined-phone', label: 'The joined list on a phone', state: 'phone', viewport: 'phone', fixtures: joined },
  ],
})
