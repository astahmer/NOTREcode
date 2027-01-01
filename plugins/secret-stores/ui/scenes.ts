import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * Settings › Secrets' scenes (`plugins/secret-stores/src/ui/secrets.ts`): what `secrets.list` answers on a machine with a
 * keychain key used by an account, a file key used by a plugin setting, a key nothing stores yet, and one paired server.
 */

const day = 24 * 60 * 60 * 1000
const now = Date.UTC(2026, 11, 13, 12, 0, 0)

const entry = (fields: {
  readonly alias: string
  readonly store: string | null
  readonly scopes: ReadonlyArray<'global' | 'project' | 'local'>
  readonly uses: ReadonlyArray<{ readonly source: string; readonly where: string }>
  readonly createdAt?: number
  readonly lastUsedAt?: number
}) => ({
  alias: fields.alias,
  variable: `NOTRECODE_SECRET_${fields.alias}`,
  state: fields.store === null ? 'missing' : 'set',
  store: fields.store,
  scopes: fields.scopes,
  uses: fields.uses,
  createdAt: fields.createdAt ?? null,
  updatedAt: fields.createdAt ?? null,
  lastUsedAt: fields.lastUsedAt ?? null,
})

const listed = {
  ok: true as const,
  output: {
    secrets: [
      entry({
        alias: 'ANTHROPIC_API_KEY',
        store: 'keychain',
        scopes: ['global'],
        uses: [{ source: 'accounts', where: 'accounts.acc_7' }],
        createdAt: now - 3 * day,
        lastUsedAt: now - 5 * 60 * 1000,
      }),
      entry({
        alias: 'BRAVE_API_KEY',
        store: 'file',
        scopes: ['project'],
        uses: [{ source: 'project', where: 'plugins.builtin.web-tools.config.search.key' }],
        createdAt: now - 40 * day,
      }),
      entry({
        alias: 'VAPID_KEY',
        store: null,
        scopes: ['global'],
        uses: [{ source: 'installation', where: 'plugins.builtin.inbox.config.webPush.vapidKey' }],
      }),
    ],
    problems: [],
  },
}

const project = '/Users/me/dev/notrecode'

const around = [
  {
    operation: 'web.servers',
    reply: { ok: true as const, output: { servers: [{ name: 'build-box', url: 'https://build-box.example.com', status: 'online', lastSeenAt: now }] } },
  },
  {
    operation: 'projects.list',
    reply: {
      ok: true as const,
      output: {
        projects: [
          {
            path: project,
            name: 'notrecode',
            addedAt: now - 40 * day,
            lastUsedAt: now,
            threads: 3,
            position: null,
            image: null,
            imageSource: null,
            pinnedAt: null,
            archivedAt: null,
          },
        ],
      },
    },
  },
  {
    operation: 'runtime.info',
    reply: {
      ok: true as const,
      output: {
        profile: 'server',
        home: '/Users/me/.notrecode',
        project,
        participant: { id: 'local', kind: 'human' },
        sqlite: '/Users/me/.notrecode/notrecode.sqlite',
        plugins: { load: 'watch', sources: [], builtin: ['secret-stores'] },
        approvals: 'ask',
        trust: null,
        bootMillis: 420,
        server: { url: 'http://127.0.0.1:7340', wsUrl: 'ws://127.0.0.1:7340' },
        uptime: { since: now - day, restarts: 0, reloads: 0 },
        pendingRestart: [],
        hot: null,
      },
    },
  },
]

const populated = [{ operation: 'secrets.list', reply: listed }, ...around]

export default defineScenes({
  plugin: 'secret-stores',
  scenes: [
    {
      id: 'secret-stores-empty',
      label: 'No secret yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'secrets.list', reply: { ok: true, output: { secrets: [], problems: [] } } }, ...around],
    },
    { id: 'secret-stores-loading', label: 'Reading the secrets', state: 'loading', viewport: 'desktop', fixtures: around },
    {
      id: 'secret-stores-error',
      label: 'The list cannot be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'secrets.list', reply: { ok: false, error: 'ResolutionError: secrets.list is not registered' } }, ...around],
    },
    { id: 'secret-stores-populated', label: 'Three secrets, one missing', state: 'populated', viewport: 'desktop', fixtures: populated },
    { id: 'secret-stores-phone', label: 'The same on a phone', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
