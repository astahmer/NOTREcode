export const PULL_REQUESTS_PANEL_KIND = 'pr-cockpit.pull-requests'

export const PULL_REQUESTS_PANEL_PARAMS = ['state', 'involvement', 'projects', 'draft', 'review', 'checks', 'author', 'labels', 'sort', 'search'] as const
export type PullRequestsPanelParam = (typeof PULL_REQUESTS_PANEL_PARAMS)[number]

export const PULL_REQUEST_PANEL_KIND = 'pr-cockpit.pull-request'

/** `pullRequest` holds `host`, `repository` and `number` as one value because the layout tells two panels of a kind apart by one param (`PanelKind.instanceKey`). */
export const PULL_REQUEST_PANEL_PARAMS = ['pullRequest', 'host', 'repository', 'number', 'remark'] as const
export type PullRequestPanelParam = (typeof PULL_REQUEST_PANEL_PARAMS)[number]

export const PULL_REQUEST_PANEL_INSTANCE_KEY = 'pullRequest' satisfies PullRequestPanelParam

export const PULL_REQUEST_PANEL_NEEDS = ['host', 'repository', 'number'] as const satisfies ReadonlyArray<PullRequestPanelParam>

export const THREAD_PULL_REQUESTS_PANEL_KIND = 'pr-cockpit.thread-pull-requests'

export const THREAD_PULL_REQUESTS_PANEL_PARAMS = ['threadId'] as const
export type ThreadPullRequestsPanelParam = (typeof THREAD_PULL_REQUESTS_PANEL_PARAMS)[number]

export const THREAD_PULL_REQUESTS_PANEL_INSTANCE_KEY = 'threadId' satisfies ThreadPullRequestsPanelParam

export const THREAD_PULL_REQUEST_BADGE_SLOT_ITEM = 'pr-cockpit.thread-pull-request-badge'

export const PULL_REQUESTS_RAIL_BUTTON = 'pr-cockpit-open-pull-requests'

/** `to: 'main'` moves the one open instance there from wherever it sits and wins over the place the page remembers for the kind on this device. */
export const OPEN_PULL_REQUESTS_IN_MAIN = { kind: PULL_REQUESTS_PANEL_KIND, to: 'main' } as const
