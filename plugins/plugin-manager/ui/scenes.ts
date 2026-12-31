import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { InstallationVersion, MarketEntry, PluginSummary, UpdateStatus } from '../src/contracts.ts'

/**
 * The Update NOTREcode panel's scenes (`plugins/plugin-manager/src/ui/update.ts`): a checkout that is up to date, the first
 * read in flight, a checkout the panel cannot read, and one behind its remote with the revisions it would take, on a
 * desktop and on a phone. A scene answers `installation.version` and `installation.updates`, so the viewer and the
 * capture runner draw the real panel.
 *
 * Discover's scenes (`plugins/plugin-manager/src/ui/discover/discover.ts`, ids `plugin-manager-discover-*`): an empty
 * catalog, the first read in flight, a catalog the panel cannot read, and three plugins on a desktop and on a phone. They
 * answer `plugins.catalog` and `onboarding.status`; no entry carries a screenshot, so no `plugins.asset` read is made.
 *
 * Settings › Plugins (`src/ui/manager.ts`): no plugin loaded yet, the first read in flight, a list the page cannot read,
 * and a list across three Settings headings with one plugin off, one failing and one installed, on a desktop and on a
 * phone. A scene answers `plugins.list` and `profiles.list`. The packs panel has no scene yet.
 *
 * Share on a solo home (`src/ui/share-entry.ts`, multiplayer M34): pressed open, listing what sharing turns on, on a desktop
 * and on a phone. A scene answers `sharing.status`.
 *
 * Settings › General › Zen mode (`src/ui/zen-mode.ts`): off on a desktop, on on a phone. A scene answers `presets.active`.
 *
 * Settings › People & sharing › Sharing (`src/ui/sharing-settings.ts`, multiplayer M36): a solo home with Turn on sharing,
 * on a desktop and on a phone. A scene answers `sharing.status`. M42 adds a team home offering Switch back to solo, and a
 * shared home listing what keeps it shared with the button disabled, each on a desktop and on a phone.
 *
 * Join a team (`src/ui/join-team.ts`, multiplayer M39): the palette's "Join with a code" form on a solo home, before Join,
 * on a desktop and on a phone. A scene answers `sharing.status`; nothing else is read before Join.
 */

const plugin = (over: Partial<PluginSummary> & Pick<PluginSummary, 'id' | 'name'>): PluginSummary => ({
  description: '',
  kind: 'builtin',
  status: 'enabled',
  version: '0.3.0',
  source: 'builtin',
  exposes: [],
  calls: [],
  permissions: [],
  missing: [],
  placement: 'local',
  configurable: false,
  area: 'general',
  icon: null,
  screenshots: 0,
  core: false,
  hosts: [],
  tags: [],
  onboarding: 0,
  diagnostics: [],
  ...over,
})

const plugins: ReadonlyArray<PluginSummary> = [
  plugin({ id: 'threads', name: 'Threads', description: 'Threads with agents, one per task.', core: true, tags: ['collaboration'] }),
  plugin({ id: 'inbox', name: 'Inbox', description: 'What needs you, across threads.', status: 'disabled', configurable: true, tags: ['collaboration'] }),
  plugin({ id: 'usage', name: 'Usage', description: 'Tokens and spend per model and thread.', area: 'data', tags: ['observability'] }),
  plugin({
    id: 'budgets',
    name: 'Budgets',
    description: 'Spend limits per window.',
    area: 'advanced',
    status: 'failed',
    diagnostics: ['budgets is enabled but serves nothing'],
    tags: ['observability'],
  }),
  plugin({ id: 'greeter', name: 'Greeter', description: 'Greets people.', kind: 'installed', source: '/home/pat/greeter', area: null, version: '1.0.0' }),
]

const noProfile = {
  operation: 'profiles.list',
  reply: {
    ok: true as const,
    output: {
      active: null,
      base: { name: 'notrecode', file: '/Users/me/dev/notrecode/profiles/notrecode.json', description: 'What the build ships.' },
      chosen: false,
      profiles: [],
    },
  },
}

const version: InstallationVersion = {
  version: '0.3.0',
  commit: `a1b2c3d4${'e'.repeat(32)}`,
  commitUrl: `https://github.com/astahmer/notrecode/commit/a1b2c3d4${'e'.repeat(32)}`,
  releasedAt: '2025-12-01T10:00:00Z',
  source: 'checkout',
}

const upToDate: UpdateStatus = {
  checkout: {
    directory: '/home/pat/notrecode',
    vcs: 'git',
    remote: 'origin',
    branch: 'main',
    head: 'a1b2c3d4',
    headAt: 1_797_200_000_000 - 5 * 60 * 60_000,
    repositoryUrl: 'https://github.com/astahmer/notrecode',
  },
  behind: 0,
  ahead: 0,
  restart: 0,
  notRunning: [],
  restartPlan: null,
  incoming: [],
  files: 0,
  installs: false,
  fetchedAt: null,
  canApply: false,
  blocked: null,
  changed: [],
  commands: ['cd /home/pat/notrecode', 'git fetch origin main', 'git merge --ff-only origin/main', 'pnpm install', 'notre serve'],
  unavailable: null,
}

const revision = (short: string, subject: string, author: string, hoursAgo: number) => ({
  commit: `${short}${'0'.repeat(32)}`,
  short,
  subject,
  author,
  // Fixed, so the scene index regenerates the same data: a day and a year fall out of the age the viewer renders.
  at: 1_797_200_000_000 - hoursAgo * 60 * 60_000,
})

const behind: UpdateStatus = {
  ...upToDate,
  behind: 4,
  incoming: [
    revision('yxvllqnt', 'feat(portals): list listening ports with Share instead of a raw port form', 'pat', 3),
    revision('tnwrytty', 'fix(ui): align the backdrop fade', 'neolectron', 26),
    revision('kqzmpors', 'feat(agent-browser): draw the page as a browser window', 'pat', 50),
    revision('wlxnvuts', 'docs(research): panel audit re-score', 'Josselin', 200),
  ],
  files: 23,
  installs: true,
  canApply: true,
}

const answered = <A>(output: A) => ({ ok: true as const, output })

const market = (id: string, extra: Partial<MarketEntry>): MarketEntry => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  description: `${id} for this installation`,
  kind: 'builtin',
  status: 'enabled',
  version: '0.3.0',
  source: 'builtin',
  area: 'general',
  tags: [],
  icon: null,
  core: false,
  onboarding: 0,
  pitch: null,
  useCases: [],
  features: [],
  screenshots: [],
  install: null,
  path: null,
  integrity: null,
  signature: null,
  signer: null,
  listedBy: null,
  recommended: false,
  updatedAt: null,
  ...extra,
})

const catalog = {
  entries: [
    market('backlog', {
      status: 'disabled',
      tags: ['collaboration', 'agents'],
      pitch: 'A kanban board shared by people and agents.',
      features: [{ id: 'board', title: 'The board', summary: 'Columns of items you move with the keyboard.', surfaces: ['web', 'cli'] }],
    }),
    market('goals', { tags: ['agents'], pitch: 'Keep a goal in view while you work.' }),
    market('threads', { core: true, tags: ['collaboration'] }),
  ],
  packs: [],
  sources: [],
}

/** What `sharing.status` answers on a fresh home: solo, and the four people built-ins one press turns on. */
const solo = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [
    { id: 'members', name: 'Members', description: 'Organizations, projects, members, roles and who may open each thread.' },
    { id: 'invites', name: 'Invites', description: 'Invitations into a thread: a browser link for one person or anyone.' },
    { id: 'comments', name: 'Comments', description: 'Comment on a thread’s messages for the people sharing it.' },
    { id: 'drafts', name: 'Drafts', description: 'Shared drafts several people and agents co-edit.' },
  ],
  mode: 'solo',
  profile: null,
  holds: [],
}

/** A team home nothing is shared from yet: `sharing.start --team` ran, nobody was invited, so the way back is open. */
const team = {
  on: true,
  reason: 'setting',
  summary: 'Shared: the team profile is on for this installation',
  adds: [],
  mode: 'team',
  profile: 'team',
  holds: [],
}

/** A home that shares with people: what it holds for them is listed, and Switch back to solo waits. */
const held = {
  on: true,
  reason: 'data',
  detail: 'members_orgs',
  summary: 'Shared: this installation holds people data (members_orgs)',
  adds: [],
  mode: 'shared',
  profile: null,
  holds: [
    { kind: 'data', id: 'members_orgs', label: '1 organization' },
    { kind: 'data', id: 'invites', label: '3 invitations' },
    { kind: 'data', id: 'comments', label: '12 comments' },
    { kind: 'token', id: 'josselin', label: 'josselin signs in with a server token' },
  ],
}

const noSteps = { operation: 'onboarding.status', reply: answered({ complete: true, steps: [] }) }

export default defineScenes({
  plugin: 'plugin-manager',
  scenes: [
    {
      id: 'plugin-manager-plugins-empty',
      label: 'No plugin loaded yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.list', reply: answered([]) }, noProfile],
    },
    {
      id: 'plugin-manager-plugins-loading',
      label: 'Reading the plugins',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [noProfile],
    },
    {
      id: 'plugin-manager-plugins-error',
      label: 'A list the page cannot read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.list', reply: { ok: false, error: 'Disconnected' } }, noProfile],
    },
    {
      id: 'plugin-manager-plugins-populated',
      label: 'Five plugins under three headings',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.list', reply: answered(plugins) }, noProfile],
    },
    {
      id: 'plugin-manager-plugins-phone',
      label: 'Five plugins under three headings, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'plugins.list', reply: answered(plugins) }, noProfile],
    },
    {
      id: 'plugin-manager-update-empty',
      label: 'Up to date with its remote',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'installation.version', reply: answered(version) },
        { operation: 'installation.updates', reply: answered(upToDate) },
      ],
    },
    {
      id: 'plugin-manager-update-loading',
      label: 'Reading the checkout',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'installation.version', reply: answered(version) }],
    },
    {
      id: 'plugin-manager-update-error',
      label: 'A checkout the panel cannot read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'installation.version', reply: answered(version) },
        {
          operation: 'installation.updates',
          reply: { ok: false, error: 'git rev-parse --short=8 HEAD exited with 128: fatal: not a git repository (or any of the parent directories): .git' },
        },
      ],
    },
    {
      id: 'plugin-manager-update-populated',
      label: 'Four revisions waiting',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'installation.version', reply: answered(version) },
        { operation: 'installation.updates', reply: answered(behind) },
      ],
    },
    {
      id: 'plugin-manager-update-phone',
      label: 'Four revisions waiting, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'installation.version', reply: answered(version) },
        { operation: 'installation.updates', reply: answered(behind) },
      ],
    },
    {
      id: 'plugin-manager-discover-empty',
      label: 'Discover with nothing to list',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.catalog', reply: answered({ entries: [], packs: [], sources: [] }) }, noSteps],
    },
    {
      id: 'plugin-manager-discover-loading',
      label: 'Discover reading the plugins',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [noSteps],
    },
    {
      id: 'plugin-manager-discover-error',
      label: 'Discover when the catalog cannot be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.catalog', reply: { ok: false, error: 'plugins.catalog is not served by this installation' } }, noSteps],
    },
    {
      id: 'plugin-manager-discover-populated',
      label: 'Discover with three plugins',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'plugins.catalog', reply: answered(catalog) }, noSteps],
    },
    {
      id: 'plugin-manager-discover-phone',
      label: 'Discover with three plugins, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'plugins.catalog', reply: answered(catalog) }, noSteps],
    },
    {
      id: 'plugin-manager-share-populated',
      label: 'Share on a solo home, listing what sharing enables',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-join-team-populated',
      label: 'Join a team on a solo home, before Join',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-join-team-phone',
      label: 'Join a team on a solo home, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-share-phone',
      label: 'Share on a solo home, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-zen-mode-off',
      label: 'Settings › Zen mode while it is off, with Enable zen mode',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'presets.active', reply: answered([]) }],
    },
    {
      id: 'plugin-manager-zen-mode-on-phone',
      label: 'Settings › Zen mode while it is on, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'presets.active', reply: answered(['zen']) }],
    },
    {
      id: 'plugin-manager-sharing-settings-populated',
      label: 'Settings › Sharing on a solo home, with Enable sharing',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-sharing-settings-phone',
      label: 'Settings › Sharing on a solo home, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'sharing.status', reply: answered(solo) }],
    },
    {
      id: 'plugin-manager-sharing-settings-team',
      label: 'Settings › Sharing on a team home, with Switch back to solo',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'sharing.status', reply: answered(team) }],
    },
    {
      id: 'plugin-manager-sharing-settings-team-phone',
      label: 'Settings › Sharing on a team home, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'sharing.status', reply: answered(team) }],
    },
    {
      id: 'plugin-manager-sharing-settings-held',
      label: 'Settings › Sharing on a home that shares with people: what keeps it shared, and no way back yet',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'sharing.status', reply: answered(held) }],
    },
    {
      id: 'plugin-manager-sharing-settings-held-phone',
      label: 'Settings › Sharing on a home that shares with people, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'sharing.status', reply: answered(held) }],
    },
  ],
})
