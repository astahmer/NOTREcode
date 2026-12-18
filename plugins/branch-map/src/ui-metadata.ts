import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Branch map: every agent's jj branch as one ray off main, live work on one side and parked work on the other. Two
 * panels keep their own orientation, selection and camera.
 */
export const branchMapPanel = {
  _tag: 'PanelKind',
  plugin: 'branch-map',
  id: 'branch-map',
  workSurface: true,
  title: 'Branch map',
  icon: 'branch',
  multiple: true,
  description: 'Every agent’s branch off main, coloured by what it needs: an answer, a conflict fixed, a landing, or nothing yet.',
  keywords: 'branch map stack jj bookmarks agents waiting conflicts landing graph',
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/branch-map/ui/branch-map' },
} satisfies UiContribution

const openMap = { command: 'page.panel.open', input: { kind: 'branch-map', params: { threadId: '{threadId}' } } }

/** The map at a glance in the thread's context column: how many branches need what, each count opening the map. */
export const branchMapCard = {
  _tag: 'ContextCard',
  plugin: 'branch-map',
  id: 'branch-map',
  title: 'Branch map',
  icon: 'branch',
  rank: 720,
  query: { operation: 'branchMap.counts', input: { thread: '{threadId}' } },
  summary: ['{live} live · {parked} parked'],
  facts: [
    { label: 'Waiting on you', value: ['{question}'], open: openMap, when: { field: 'question' } },
    { label: 'Conflicted', value: ['{conflict}'], open: openMap, when: { field: 'conflict' } },
    { label: 'Landing', value: ['{landing}'], open: openMap, when: { field: 'landing' } },
    { label: 'Working', value: ['{working}'], open: openMap, when: { field: 'working' } },
    { label: 'Parked', value: ['{parked}'], open: openMap, when: { field: 'parked' } },
  ],
  actions: [{ id: 'open', title: 'Branch map', ...openMap, quiet: true }],
} satisfies UiContribution
