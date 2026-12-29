import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import {
  OPEN_PULL_REQUESTS_IN_MAIN,
  PULL_REQUEST_PANEL_INSTANCE_KEY,
  PULL_REQUEST_PANEL_KIND,
  PULL_REQUEST_PANEL_NEEDS,
  PULL_REQUEST_PANEL_PARAMS,
  PULL_REQUESTS_PANEL_KIND,
  PULL_REQUESTS_RAIL_BUTTON,
  PULL_REQUESTS_PANEL_PARAMS,
  THREAD_PULL_REQUEST_BADGE_SLOT_ITEM,
  THREAD_PULL_REQUESTS_PANEL_INSTANCE_KEY,
  THREAD_PULL_REQUESTS_PANEL_KIND,
  THREAD_PULL_REQUESTS_PANEL_PARAMS,
} from './contracts/pr-cockpit-panels.ts'
import { prCockpitPullRequestsRefetchSignals } from './contracts/pull-request-refresh-contracts.ts'
import { prCockpitReviewRequestCount } from './contracts/review-request-count-contract.ts'
import { prCockpitThreadsPullRequestBadges } from './contracts/thread-pull-requests-contracts.ts'

const pullRequestsPanelKind = {
  _tag: 'PanelKind',
  plugin: 'pr-cockpit',
  id: PULL_REQUESTS_PANEL_KIND,
  title: 'Pull requests',
  description: 'Pull requests in your projects’ repositories, by merge readiness, with filters and search.',
  icon: 'pullRequest',
  multiple: false,
  opensIn: 'main',
  pageColumn: false,
  params: PULL_REQUESTS_PANEL_PARAMS,
  paletteLabel: 'Open pull requests',
  keywords: 'pr prs code review merge checks github forge',
  badge: { operation: prCockpitReviewRequestCount.id, field: 'count', watch: prCockpitPullRequestsRefetchSignals.id },
  source: { _tag: 'Island', module: '@notrecode/pr-cockpit/ui/pull-request-list' },
} satisfies UiDeclaration

const pullRequestsRailButton = {
  _tag: 'SlotItem',
  plugin: 'pr-cockpit',
  slot: 'shell.rail-foot',
  id: PULL_REQUESTS_RAIL_BUTTON,
  title: 'Pull requests',
  icon: 'pullRequest',
  // Board 100, Install 200, Notifications 300.
  rank: 150,
  source: { _tag: 'Command', command: 'page.panel.open', input: { ...OPEN_PULL_REQUESTS_IN_MAIN } },
} satisfies UiDeclaration

const pullRequestPanelKind = {
  _tag: 'PanelKind',
  plugin: 'pr-cockpit',
  id: PULL_REQUEST_PANEL_KIND,
  title: 'Pull request',
  description: 'One pull request: its description, reviewers, labels, checks and what it needs next.',
  icon: 'pullRequest',
  multiple: true,
  params: PULL_REQUEST_PANEL_PARAMS,
  instanceKey: PULL_REQUEST_PANEL_INSTANCE_KEY,
  needs: PULL_REQUEST_PANEL_NEEDS,
  opensIn: 'beside',
  keywords: 'pr code review merge checks github forge detail',
  source: { _tag: 'Island', module: '@notrecode/pr-cockpit/ui/pull-request-detail' },
} satisfies UiDeclaration

const threadPullRequestsPanelKind = {
  _tag: 'PanelKind',
  plugin: 'pr-cockpit',
  id: THREAD_PULL_REQUESTS_PANEL_KIND,
  title: 'Linked pull requests',
  description: 'The pull requests linked to a thread: found from its branch or linked by you, with where each stands.',
  icon: 'pullRequest',
  multiple: true,
  params: THREAD_PULL_REQUESTS_PANEL_PARAMS,
  instanceKey: THREAD_PULL_REQUESTS_PANEL_INSTANCE_KEY,
  threadLauncher: true,
  opensIn: 'beside',
  keywords: 'pr pull request thread branch link linked github forge',
  source: { _tag: 'Island', module: '@notrecode/pr-cockpit/ui/thread-pull-requests' },
} satisfies UiDeclaration

const threadPullRequestBadgeSlotItem = {
  _tag: 'SlotItem',
  plugin: 'pr-cockpit',
  slot: 'thread.row.badges',
  id: THREAD_PULL_REQUEST_BADGE_SLOT_ITEM,
  title: 'Linked pull request',
  requires: [prCockpitThreadsPullRequestBadges.id],
  source: { _tag: 'Island', module: '@notrecode/pr-cockpit/ui/thread-pull-request-badge' },
} satisfies UiDeclaration

export const prCockpitUiContributions: ReadonlyArray<UiDeclaration> = [
  pullRequestsPanelKind,
  pullRequestsRailButton,
  pullRequestPanelKind,
  threadPullRequestsPanelKind,
  threadPullRequestBadgeSlotItem,
]
