import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Branch map: every agent's jj branch as one ray off main, live work on one side and parked work on the other. Two
 * panels keep their own orientation, selection and camera.
 */
export const branchMapPanel = {
  _tag: 'PanelKind',
  plugin: 'branch-map',
  id: 'branch-map',
  title: 'Branch map',
  icon: 'branch',
  multiple: true,
  description: 'Every agent’s branch off main, coloured by what it needs: an answer, a conflict fixed, a landing, or nothing yet.',
  keywords: 'branch map stack jj bookmarks agents waiting conflicts landing graph',
  params: ['threadId'],
  // The map’s own bar (find, zoom, fit) is the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/branch-map/ui/branch-map' },
} satisfies UiContribution

const openMap = { command: 'page.panel.open', input: { kind: 'branch-map', params: { threadId: '{threadId}' } } }

/** The map at a glance in the thread's context column: how many branches need what, each row opening the map. */
export const branchMapCard = {
  _tag: 'ContextCard',
  plugin: 'branch-map',
  id: 'branch-map',
  title: 'Branch map',
  icon: 'branch',
  rank: 720,
  query: { operation: 'branchMap.counts', input: { thread: '{threadId}' } },
  summary: ['{live} live · {parked} inactive'],
  // One row per state that holds a branch: its mark, its name, its count at the line's end (owner 2026-12-18: the
  // label-and-value grid wrapped "Waiting on you" and left the counts adrift mid-card).
  rows: { list: 'states', label: ['{label}'], state: 'mark', value: ['{branches}'], open: openMap },
  // A handful of counts reads as one line of chips (owner c90bce37), not a list as long as the card's other rows.
  rowsAs: 'stats',
  // Repo-wide overview: keep it in the desktop column and the mobile Context sheet, not dominating a thread's one-line strip with "0 live · N parked".
  strip: false,
  // The header's quiet icon verb, as the Questions card's: open the map larger, no places caret beside it (owner
  // 2026-12-19: a graph glyph beside a caret read as an odd button group). The card's own icon already leads the line.
  actions: [{ id: 'open', title: 'Branch map', icon: 'expand', ...openMap, places: false, quiet: true, head: true }],
} satisfies UiContribution
