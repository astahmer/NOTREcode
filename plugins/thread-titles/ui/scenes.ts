import { defineScenes } from '@notrecode/ui-scenes/contracts'

const at = 1_766_000_000_000

const account = (id: string, displayName: string) => ({
  account: {
    id,
    kind: 'codex' as const,
    displayName,
    host: 'local',
    profileDir: `/home/sandbox/.codex/${id}`,
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: at - 86_400_000,
  },
  auth: null,
  quota: null,
  readDueAt: null,
})

const ok = <A>(output: A) => ({ ok: true as const, output })
const accounts = [account('codex-work', 'Codex Work')]

export default defineScenes({
  plugin: 'thread-titles',
  scenes: [
    {
      id: 'thread-titles-empty',
      label: 'No title model chosen',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'accounts.list', reply: ok([]) }],
    },
    {
      id: 'thread-titles-loading',
      label: 'Reading the chosen account',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'thread-titles-error',
      label: 'The account list could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'accounts.list', reply: { ok: false, error: 'accounts.list failed: the store is locked' } }],
    },
    {
      id: 'thread-titles-populated',
      label: 'A title model chosen',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'accounts.list', reply: ok(accounts) }],
    },
    {
      id: 'thread-titles-phone',
      label: 'A title model chosen on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'accounts.list', reply: ok(accounts) }],
    },
  ],
})
