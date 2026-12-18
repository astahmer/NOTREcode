import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'

/**
 * The Secrets page's scenes (`plugins/secret-sharing/src/ui/secrets.ts`): what `secrets.list` and `secrets.grants.list`
 * answer on an owner machine that shares two keys with a build box and one with a laptop, and has one grant an agent proposed.
 */

const buildBox = 'did:key:z6MkhqYWyttFkKKoCiFn718qpMzfEmnMrQKgtppHrFnw3dQP'
const laptop = 'did:key:z6MkoQ7Dmkae9AjRkJ1fq1iAxgunjTi4wLog8jZ5HEJP4551'

const use = (where: string) => ({ source: 'config', where })

const secret = (alias: string, store: string | null) => ({
  alias,
  variable: `NOTRECODE_SECRET_${alias}`,
  state: store === null ? 'missing' : 'set',
  store,
  scopes: ['global'],
  uses: [use(`models.accounts.${alias.toLowerCase()}`)],
  createdAt: null,
  updatedAt: null,
  lastUsedAt: null,
})

const listed = {
  ok: true as const,
  output: {
    secrets: [secret('DISCORD_TOKEN', 'keychain'), secret('HETZNER_TOKEN', 'keychain'), secret('OPENAI_API_KEY', 'file'), secret('GITHUB_TOKEN', null)],
    problems: [],
  },
}

const grant = (id: string, secretAlias: string, machine: string, machineLabel: string, scope: string, state: string, proposedBy = 'local') => ({
  id,
  secret: secretAlias,
  machine,
  machineLabel,
  scope,
  state,
  note: state === 'proposed' ? 'the eval worker on the build box needs it for nightly runs' : null,
  proposedBy,
  createdAt: 1_766_000_000_000,
  approvedAt: state === 'active' ? 1_766_000_000_000 : null,
  approvedBy: state === 'active' ? 'local' : null,
  revokedAt: null,
  lastUsedAt: null,
})

const grants = {
  ok: true as const,
  output: {
    grants: [
      grant('sgr_discordbridge', 'DISCORD_TOKEN', buildBox, 'build-box', 'bridge', 'active'),
      grant('sgr_discordagent', 'DISCORD_TOKEN', laptop, 'laptop', 'agent', 'active'),
      grant('sgr_hetznerfleet', 'HETZNER_TOKEN', buildBox, 'build-box', 'fleet', 'active'),
      grant('sgr_openaifleet', 'OPENAI_API_KEY', buildBox, 'build-box', 'fleet', 'proposed', 'claude'),
    ],
  },
}

/** What the share form's picker lists: the peer build-box by key, and fleet workers by their fleet id. */
const machines = {
  ok: true as const,
  output: [
    { id: buildBox, name: 'build-box', kind: 'peer', online: null },
    { id: 'fleet:mini', name: 'mini', kind: 'worker', online: true },
    { id: 'fleet:old-mac', name: 'old-mac', kind: 'worker', online: false },
  ],
}

const populated = [
  { operation: 'secrets.list', reply: listed },
  { operation: 'secrets.grants.list', reply: grants },
  { operation: 'secrets.machines', reply: machines },
]

export default defineScenes({
  plugin: 'secret-sharing',
  scenes: [
    {
      id: 'secret-sharing-empty',
      label: 'No secret yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'secrets.list', reply: { ok: true, output: { secrets: [], problems: [] } } },
        { operation: 'secrets.grants.list', reply: { ok: true, output: { grants: [] } } },
      ],
    },
    { id: 'secret-sharing-loading', label: 'Reading the secrets', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'secret-sharing-error',
      label: 'Secret sharing is off',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'secrets.list', reply: listed },
        { operation: 'secrets.grants.list', reply: { ok: false, error: 'ResolutionError: secrets.grants.list is not registered' } },
      ],
    },
    { id: 'secret-sharing-populated', label: 'Shared with two machines, one grant waiting', state: 'populated', viewport: 'desktop', fixtures: populated },
    { id: 'secret-sharing-phone', label: 'The same on a phone', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
