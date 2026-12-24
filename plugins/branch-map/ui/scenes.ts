import type { Schema } from 'effect'
import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Branch map (`plugins/branch-map/src/ui/branch-map.ts`): reading the repository, a project that is not jj, a
 * repository with nothing off main, and a morning of agent work — a question, a conflict, a landing, two agents working,
 * a three-deep stack with side branches and parked work — on desktop and phone.
 */

const now = 1765999910000
const hour = 3_600_000

const revision = (changeId: string, title: string, hoursAgo: number, conflict = false) => ({
  changeId,
  uniquePrefix: changeId.slice(0, 2),
  commitId: `${changeId.slice(0, 4)}9c01e2f3a4b5`,
  title,
  at: now - hoursAgo * hour,
  conflict,
  empty: false,
})

const branch = (
  id: string,
  name: string,
  parent: string | null,
  state: 'question' | 'conflict' | 'landing' | 'working' | 'idle' | 'landed',
  forkHours: number,
  tipHours: number,
  fields: { readonly thread?: string; readonly question?: string; readonly titles?: ReadonlyArray<string> } = {},
) => ({
  id,
  name,
  kind: fields.thread === undefined ? ('bookmark' as const) : ('workspace' as const),
  parent,
  forkAt: now - forkHours * hour,
  tipAt: now - tipHours * hour,
  state,
  thread: fields.thread === undefined ? null : { id: `th_${id}`, title: fields.thread },
  question: fields.question ?? null,
  revisions: (fields.titles ?? [`feat: ${name}`]).map((title, index) =>
    revision(`${id}${'klmnopqrstuvwxyz'.slice(index, index + 6)}`, title, tipHours + index * 0.5, state === 'conflict' && index === 0),
  ),
})

const morning = {
  root: '/Users/me/dev/notrecode',
  trunk: 'main',
  trunkCommit: '9c01e2f3a4b5d6e7f8091a2b3c4d5e6f708192a3',
  trunkSync: { remote: 'main@origin', ahead: 0, behind: 2, at: now - 5 * hour, remoteAt: now - 2 * hour },
  windowDays: 14,
  truncated: false,
  readAt: now,
  sources: [
    { source: 'vcs' as const, state: 'ok' as const, message: null },
    { source: 'runs' as const, state: 'ok' as const, message: null },
    { source: 'questions' as const, state: 'ok' as const, message: null },
    { source: 'landing' as const, state: 'ok' as const, message: null },
  ],
  branches: [
    branch('kq', 'palette-scope-chip', null, 'question', 30, 1, {
      thread: 'Palette scope chip',
      question: 'Land on main now or wait for the palette stack?',
      titles: ['feat(palette): one scope chip and an action bar', 'fix(palette): the first ⌘K takes the field'],
    }),
    branch('mr', 'l-land-line-queue', null, 'working', 26, 0.2, {
      thread: 'Land line queue',
      titles: ['feat(integration-queue): delete_landed forgets bookmarks'],
    }),
    branch('ms', 'l-land-line-queue-2', 'mr', 'working', 20, 0.5, {
      thread: 'Queue card lines',
      titles: ['fix(web): the queue card lines up with the composer'],
    }),
    branch('mt', 'queue-card-lines', 'mr', 'idle', 22, 9, { titles: ['fix(agent-loop): one queued message per turn'] }),
    branch('mu', 'edited-queue-msg', 'ms', 'landing', 12, 2, {
      thread: 'Edited queue message',
      titles: ['fix(agent-loop): an edited queued message keeps its place'],
    }),
    branch('nv', 'fix-vcs-jj-rebase', null, 'conflict', 18, 3, { thread: 'Rebase vcs-jj', titles: ['refactor(workspace): one VCS contract for jj and git'] }),
    branch('ow', 'theme-settings', null, 'idle', 70, 40, { titles: ['fix(web): register theme settings'] }),
    branch('ox', 'theme-dark', 'ow', 'idle', 40, 38),
    branch('py', 'agent-web-ux-enter-sends', null, 'working', 6, 0.1, {
      thread: 'Enter sends',
      titles: ['feat(web): Enter sends, Shift+Enter breaks the line'],
    }),
    branch('qz', 'keep/old-idea', null, 'idle', 200, 190),
    branch('ra', 'host-monitor-wait', null, 'landed', 50, 44, { thread: 'Host monitor wait' }),
  ],
}

const read = (output: typeof Schema.Json.Type) => ({ operation: 'branchMap.read', reply: { ok: true as const, output } })

export default defineScenes({
  plugin: 'branch-map',
  scenes: [
    {
      id: 'branch-map-empty',
      label: 'Nothing in the repository is ahead of main',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [read({ ...morning, branches: [] })],
    },
    { id: 'branch-map-loading', label: 'Reading the branches', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'branch-map-error',
      label: 'The project is not a jj repository',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'branchMap.read', reply: { ok: false, error: 'BranchMapUnavailable: /Users/me/dev/site is a git repository' } }],
    },
    {
      id: 'branch-map-populated',
      label: 'A morning of agent work: a question, a conflict, a landing, agents working and a stack with side branches',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [read(morning)],
    },
    {
      id: 'branch-map-phone',
      label: 'The map on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [read(morning)],
    },
  ],
})
