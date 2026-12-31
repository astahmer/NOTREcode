import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Clients panel's scenes (`plugins/server-clients/src/ui/clients-panel.ts`): what `server.clients` and `server.history`
 * answer on a serving installation where this browser, a phone signed in with a login link and a paired laptop are
 * connected, and a CLI was seen earlier.
 */

const openedAt = 1_766_000_000_000

const session = (options: {
  readonly id: string
  readonly participant: string
  readonly client: { readonly kind: string; readonly name: string; readonly host?: string; readonly platform?: string }
  readonly remoteAddress: string
  readonly transport?: string
  readonly via?: string
  readonly self?: boolean
  readonly login?: string
  readonly name?: string
}) => ({
  id: options.id,
  transport: options.transport ?? 'websocket',
  participant: { id: options.participant, kind: 'human', installation: null },
  via: options.via ?? 'token',
  client: options.client,
  name: options.name ?? null,
  remoteAddress: options.remoteAddress,
  remote: options.remoteAddress !== '127.0.0.1',
  openedAt,
  lastSeenAt: openedAt,
  closedAt: null,
  calls: 4,
  inFlight: [],
  self: options.self ?? false,
  login: options.login ?? null,
})

const clients = {
  ok: true as const,
  output: {
    serving: true,
    hint: null,
    clients: [
      session({
        id: 'c1',
        participant: 'owner',
        client: { kind: 'web', name: 'NOTREcode web', platform: 'MacIntel' },
        remoteAddress: '127.0.0.1',
        self: true,
        login: 'web-mac',
      }),
      session({
        id: 'c2',
        participant: 'owner',
        client: { kind: 'web', name: 'NOTREcode web', platform: 'iPhone' },
        remoteAddress: '100.64.0.12',
        login: 'web-iphone',
        // Named on this server (`clients.rename`): the panel lists the device by it.
        name: 'Ada’s iPhone',
      }),
      session({
        id: 'relay:did:laptop:web',
        participant: 'owner',
        client: { kind: 'web', name: 'NOTREcode web', host: 'laptop' },
        remoteAddress: 'relay:did:laptop',
        transport: 'relay',
        via: 'device',
      }),
    ],
    remote: 2,
    activeTurns: 0,
    threadTitles: {},
  },
}

const history = {
  ok: true as const,
  output: {
    sessions: [
      {
        id: 'c0',
        transport: 'websocket',
        participant: { id: 'remote-cli', kind: 'human', installation: null },
        via: 'token',
        client: { kind: 'cli', name: 'notre', host: 'build-box' },
        remoteAddress: '100.64.0.9',
        remote: true,
        openedAt: openedAt - 3_600_000,
        lastSeenAt: openedAt - 3_000_000,
        closedAt: openedAt - 3_000_000,
        calls: 3,
      },
    ],
  },
}

const populated = [
  { operation: 'server.clients', reply: clients },
  { operation: 'server.history', reply: history },
]

export default defineScenes({
  plugin: 'server-clients',
  scenes: [
    {
      id: 'server-clients-empty',
      label: 'Nobody connected',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'server.clients', reply: { ok: true, output: { serving: true, hint: null, clients: [], remote: 0, activeTurns: 0, threadTitles: {} } } },
        { operation: 'server.history', reply: { ok: true, output: { sessions: [] } } },
      ],
    },
    { id: 'server-clients-loading', label: 'Reading the clients', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'server-clients-error',
      label: 'The token lacks @admin',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'server.clients', reply: { ok: false, error: 'OperationDenied: server.clients needs @admin' } }],
    },
    { id: 'server-clients-populated', label: 'This browser, a sign-in link and a paired laptop', state: 'populated', viewport: 'desktop', fixtures: populated },
    { id: 'server-clients-phone', label: 'The same on a phone', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
