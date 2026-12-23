import type { Account } from '@notrecode/models'
import { OwnerTokens } from '@notrecode/runtime'
import { Schema } from 'effect'

/** The kernel operations the browser needs besides the runtime's client allowlist. */
const webExpose: ReadonlyArray<string> = [
  '@default',
  // The local dev UI is the owner's: it manages plugins.
  '@admin',
  // The composer, the picker and the palette: agent turns, agents and models, thread search, the tool list.
  '@ui',
  // Every exposed operation is a palette action, so the server serves each one `tools.list` offers.
  '@tools',
  // Settings > General: the registry, provenance, writes, export and import.
  'config.schema',
  'config.get',
  'config.set',
  'config.unset',
  'config.undo',
  'config.history',
  'config.revert',
  'config.diff',
  'config.search',
  'config.export',
  'config.import',
  'config.changes',
]

/** The installation's local identity: boot recovery and any in-process call stamp this participant. */
export const devParticipant = { id: 'web-dev', kind: 'human' } as const

type Json = typeof Schema.Json.Type

const isJsonObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * `--keep-config`: the settings already in the home (`notre config set` wrote them, validated) under this session's dev
 * config. Objects merge key by key; anywhere both set a value the dev config wins, so a seed never unseals the home.
 */
export const layDevConfig = (options: { readonly seed: Json | undefined; readonly dev: Json }): Json => {
  if (!isJsonObject(options.seed) || !isJsonObject(options.dev)) return options.dev
  const seed = options.seed
  const dev = options.dev
  const keys = [...new Set([...Object.keys(seed), ...Object.keys(dev)])]
  return Object.fromEntries(keys.map(key => [key, key in dev ? layDevConfig({ seed: seed[key], dev: dev[key] ?? null }) : (seed[key] ?? null)]))
}

export const ConfigFileJson = Schema.fromJsonString(Schema.Json)

/** One builtin plugin's settings in the dev config file: switched on, and its own config where a flag sets it. */
type DevBuiltinSettings = {
  readonly enabled?: boolean
  readonly config?: Json
}

export const devConfig = (options: {
  readonly serverPort: number
  /** The address the transport binds; default loopback. */
  readonly host?: string | undefined
  readonly reviewMode: string | undefined
  readonly enable: ReadonlyArray<string>
  readonly modelsAccounts: ReadonlyArray<Account> | undefined
  readonly defaultModel: string | undefined
  /** A second browser participant for co-editing proofs: its own server token, never the local identity. */
  readonly secondParticipant?: string | undefined
  /** `presence.heartbeatMillis`: a test wants two watchers listed within a second instead of ten. */
  readonly presenceHeartbeatMillis?: number | undefined
  /** `plugins.builtin.webmcp.config.reads`: a test proves the page reads (`page.visibleErrors`, `page.accessibilitySnapshot`). */
  readonly webmcpReads?: boolean | undefined
  /** `NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK=1`: isolated plugins keep the network, for tests on a host whose sandbox cannot run. */
  readonly allowUnenforcedNetwork?: boolean | undefined
  /** `web.settingsOpensIn`: the browser suites written against the Settings dialog keep it (`overlay`). */
  readonly settingsOpensIn?: string | undefined
  /** `web.setupOpens`: the browser suites written against a fresh home's shell keep it from opening `?setup` (`never`). */
  readonly setupOpens?: string | undefined
  /** `NOTRECODE_WEB_OWNER=1`: the page holds the owner's authority, as `notre serve` on loopback gives it (owner-only views). */
  readonly owner?: boolean | undefined
}) => {
  const builtin: Record<string, DevBuiltinSettings> = Object.fromEntries(options.enable.map(id => [id, { enabled: true }]))
  // `NOTRECODE_WEB_ENABLE=federation`: a `publicUrl` stands in for the fixed address federation wants (the dev transport
  // binds port 0; no peer dials it). `fleet` hosts a coordinator on a free loopback port by default.
  if (options.enable.includes('federation')) builtin.federation = { enabled: true, config: { publicUrl: 'http://127.0.0.1:7340' } }
  // Presence is off in the shipped profile: a heartbeat is only read by an on presence, so asking for one turns it on.
  if (options.presenceHeartbeatMillis !== undefined) builtin.presence = { enabled: true, config: { heartbeatMillis: options.presenceHeartbeatMillis } }
  if (options.reviewMode !== undefined) builtin.reviews = { config: { mode: options.reviewMode } }
  if (options.modelsAccounts !== undefined) builtin.models = { config: { accounts: options.modelsAccounts } }
  if (options.webmcpReads === true) builtin.webmcp = { config: { reads: true } }
  if (options.defaultModel !== undefined) builtin['agent-loop'] = { config: { modelRoute: { model: options.defaultModel, account: null, effort: null } } }
  const web: Record<string, string> = {}
  if (options.settingsOpensIn !== undefined) web.settingsOpensIn = options.settingsOpensIn
  if (options.setupOpens !== undefined) web.setupOpens = options.setupOpens
  if (Object.keys(web).length > 0) builtin.web = { config: web }
  // A dev or test home is scratch (golden rule 18): the owner's DSH keys stay unread, and their names off its screenshots.
  builtin['ai-accounts'] = { ...builtin['ai-accounts'], config: { dshCredentials: false } }
  const plugins =
    options.allowUnenforcedNetwork === true
      ? { load: 'watch' as const, builtin, isolationNetwork: { allowUnenforced: true } }
      : { load: 'watch' as const, builtin }
  return {
    participant: { ...devParticipant },
    plugins,
    server: {
      host: options.host ?? '127.0.0.1',
      port: options.serverPort,
      tokens: [
        // The owner's credential row `notre serve` mints: its participant is the dev page's, so that page is the owner.
        ...(options.owner === true ? [{ token: OwnerTokens.reference, participant: { ...devParticipant } }] : []),
        { token: 'secret:WEB_DEV_TOKEN', participant: { ...devParticipant } },
        ...(options.secondParticipant === undefined
          ? []
          : [{ token: 'secret:WEB_SECOND_TOKEN', participant: { id: options.secondParticipant, kind: 'human' as const } }]),
      ],
      expose: [...webExpose],
    },
    approvals: { mode: 'ask' },
  }
}
