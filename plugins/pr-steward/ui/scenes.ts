import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { StewardStatus } from '../src/contracts.ts'

/**
 * The PR steward under a pull request (`plugins/pr-steward/src/ui/pull-request-section.ts`): nobody watches it (the
 * command that starts a steward), the read in flight, a refused read, and a watched pull request with a failing check
 * and what the steward did about it, on a desktop and on a phone. Every scene is `example/billing#12`.
 */

const at = 1_796_490_000_000
const minute = 60_000

const steward: StewardStatus = {
  id: 'example/billing#12',
  config: { repo: 'example/billing', number: 12, threadId: 't1' },
  phase: 'watching',
  pr: {
    state: 'OPEN',
    title: 'Round totals once, on the invoice',
    url: 'https://github.com/example/billing/pull/12',
    review: null,
    mergeState: 'BLOCKED',
    head: 'c0ffee12',
    checks: 'failing',
    failingChecks: ['unit tests'],
    feedback: 0,
  },
  summary: 'Pull request example/billing#12 "Round totals once, on the invoice": OPEN · checks failing (unit tests) · 0 feedback · watching',
  triggerIds: ['pr-steward-example-billing-12'],
  lastCheckedAt: at - 2 * minute,
  actions: [
    { at: at - 2 * minute, kind: 'woke-agent', detail: 'checks failing: unit tests' },
    { at: at - 40 * minute, kind: 'updated-branch', detail: 'updated the branch from its base' },
  ],
}

/** The section reads the repository's name first, then every steward, then the one it matched. */
const repository = {
  operation: 'vcs.pullRequest.overview',
  reply: { ok: true as const, output: { root: '/work/billing', readAt: at, slug: 'example/billing', rows: [] } },
}
const watched = [
  repository,
  { operation: 'prSteward.list', reply: { ok: true as const, output: [steward] } },
  { operation: 'prSteward.status', reply: { ok: true as const, output: steward } },
]

export default defineScenes({
  plugin: 'pr-steward',
  scenes: [
    {
      id: 'pr-steward-empty',
      label: 'Nobody watches this pull request: the command that starts a steward',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [repository, { operation: 'prSteward.list', reply: { ok: true, output: [] } }],
    },
    { id: 'pr-steward-loading', label: 'The steward is still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'pr-steward-error',
      label: 'The steward could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [repository, { operation: 'prSteward.list', reply: { ok: false, error: 'StewardStorageFailed: the steward store is not open' } }],
    },
    {
      id: 'pr-steward-populated',
      label: 'A watched pull request: a failing check, and what the steward did',
      state: 'populated',
      viewport: 'desktop',
      fixtures: watched,
    },
    { id: 'pr-steward-phone', label: 'The same steward on a phone', state: 'phone', viewport: 'phone', fixtures: watched },
  ],
})
