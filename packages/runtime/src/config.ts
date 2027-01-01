import type { ConfigStoreShape, ConfigTarget, JsonObject } from '@notrecode/runtime-contracts/services'
import { EventBusSettings } from '@notrecode/events-bus/settings'
import { StorageSettings } from '@notrecode/storage/settings'
import { localParticipant, type Participant } from '@notrecode/kernel/invocation'
import {
  ApprovalCycleFullAccess,
  ApprovalMode,
  ApprovalModes,
  ApprovalPreset,
  approvalCycleDefault,
  approvalPresetDefaults,
} from '@notrecode/runtime-contracts/approvals'
import { CliFileSettings, TuiLook } from '@notrecode/runtime-contracts/cli-settings'
import { StatusLineSetting, TerminalTitleSetting } from '@notrecode/runtime-contracts/status-line'
import { defaultExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { modellessAgentModel } from '@notrecode/runtime-contracts/settings'
import { SecretReference } from '@notrecode/runtime-contracts/secret-reference'
import { Config, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import standardProfile from '../profiles/standard.json' with { type: 'json' }
import { ConfigStores } from './config-store.ts'
import { recordAt } from './json-record.ts'
import { type SharedProfileProblem, sharedProfileProblem } from './shared-profile.ts'
import { type DistributionProfile, type ResolvedProfile, ProfileVersionUnsupported, UserProfiles } from './user-profiles.ts'

export { ApprovalMode, ApprovalModes } from '@notrecode/runtime-contracts/approvals'

export const PluginLoad = Schema.Literals(['watch', 'once', 'off'])
/** `plugins.imports`: what one plugin version is made of — its own file, or the file together with everything it imports. */
const PluginImports = Schema.Literals(['file', 'closure'])
export type PluginLoad = typeof PluginLoad.Type

const participantKinds = ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'automation', 'worker'] as const

/** The identity local calls run as: who a thread, message or memory note is attributed to without a transport token. */
export const ConfiguredParticipant: Schema.Codec<Participant> = Schema.Struct({ id: Schema.NonEmptyString, kind: Schema.Literals(participantKinds) })

const ScopeChain = Schema.Struct({
  installation: Schema.optionalKey(Schema.String),
  org: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
})

export const ServerToken = Schema.Struct({ token: SecretReference, participant: ConfiguredParticipant, scope: Schema.optionalKey(ScopeChain) })
export type ServerToken = typeof ServerToken.Type

/**
 * Where an install fetches a plugin (tooling/composition/README.md, the CLI core split S2): `notrecode:standard` (the signed standard pack that
 * ships beside the binary), `npm:<package>`, `github:<owner>/<repo>[#ref]`, or `workspace:` (this checkout's own package).
 */
const PluginSourceSpec = Schema.String.check(
  Schema.isPattern(/^(?:notrecode:standard|workspace:|npm:\S+|github:[\w.-]+\/[\w.-]+(?:#\S+)?)$/u, {
    message: 'expected a plugin source: "notrecode:standard", "npm:<package>", "github:<owner>/<repo>" or "workspace:"',
  }),
)

const versionPart = String.raw`(?:0|[1-9]\d*|[xX*])(?:\.(?:0|[1-9]\d*|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`
const versionComparator = String.raw`(?:[\^~]|[<>]=?|=)?v?${versionPart}`
const versionSet = String.raw`(?:${versionPart} - ${versionPart}|${versionComparator}(?: +${versionComparator})*)`

/** An npm-style semver range (`^1.2.0`, `0.4.x`, `>=1.0.0 <2.0.0 || 3.x`): an install resolves it once and pins it in the lock. */
const VersionRange = Schema.String.check(
  Schema.isPattern(new RegExp(String.raw`^\s*${versionSet}(?:\s*\|\|\s*${versionSet})*\s*$`, 'u'), {
    message: 'expected a semver range, such as "^1.2.0", "0.4.x" or ">=1.0.0 <2.0.0"',
  }),
)

/**
 * One plugin's entry: its switch and config, and (S2) the source and range an install fetches it from. A boot reads only
 * `enabled` and `config`; `source` and `version` are read by an install, which pins what it resolved in `plugins.lock.json`.
 */
const BuiltinSettings = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Json),
  source: Schema.optionalKey(PluginSourceSpec),
  version: Schema.optionalKey(VersionRange),
}).check(
  Schema.makeFilter(entry =>
    entry.version !== undefined && entry.source === undefined
      ? 'a version range needs a source to resolve it against: add "source" ("notrecode:standard", "npm:<package>", "github:<owner>/<repo>" or "workspace:")'
      : undefined,
  ),
)
type BuiltinSettings = typeof BuiltinSettings.Type

const Probation = Schema.Struct({
  windowSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })),
  maxDefects: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
})

/** `plugins.isolationNetwork` (installation only): how isolated plugins not granted `net` lose the network. */
const IsolationNetworkFile = Schema.Struct({
  /** A command prefix that denies the network to the command after it. Default: `sandbox-exec` on macOS, `unshare` on Linux. */
  denyWrapper: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  /** With no wrapper available, run them with the network anyway. Default false: they are refused. */
  allowUnenforced: Schema.optionalKey(Schema.Boolean),
})

const ProjectPlugins = Schema.Struct({
  directories: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  load: Schema.optionalKey(PluginLoad),
  /**
   * `file` (default) reloads a plugin when its own file changes, and the files it imports stay as they were loaded for
   * the life of the process. `closure` watches every `.ts` in a plugin source, versions each plugin by its whole relative
   * import graph and loads it through Vite, so editing a helper file a plugin imports answers on the next call. Needs
   * Vite (a NOTREcode checkout).
   */
  imports: Schema.optionalKey(PluginImports),
  builtin: Schema.optionalKey(Schema.Record(Schema.String, BuiltinSettings)),
  /** Plugins installed with `plugins.install` (content under `<home>/plugins/<id>/`): `enabled` and `config` per id. */
  installed: Schema.optionalKey(Schema.Record(Schema.String, BuiltinSettings)),
})

/** A named user profile (`notre --profile mine`): lower-case letters, digits and dashes. */
export const ProfileName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/, { message: 'expected a profile name: lower-case letters, digits and dashes, at most 40, such as "mine"' }),
)

export { ProfileParts, type ProfilePart } from './profile-parts.ts'

/** One `use` entry: a profile name, and the parts in brackets when only those should apply. */
export const ProfileExtendsEntry = Schema.NonEmptyString

/** The settings a profile carries: the same plugin switches, plugin configs and approval mode a project may set. */
export const ProfileConfig = Schema.Struct({
  plugins: Schema.optionalKey(ProjectPlugins),
  approvals: Schema.optionalKey(Schema.Struct({ mode: Schema.optionalKey(ApprovalMode) })),
})
export type ProfileConfig = typeof ProfileConfig.Type

/** `.notrecode/config.json` in a project: settings a repository may carry. */
export const ProjectConfigFile = Schema.Struct({
  ...ProfileConfig.fields,
  /** The profile this repository suggests; anyone's own choice (`--profile`, `profile.default`) wins over it. */
  profile: Schema.optionalKey(Schema.Struct({ default: Schema.optionalKey(ProfileName) })),
})
export type ProjectConfigFile = typeof ProjectConfigFile.Type

/** One thread's settings: what a project file may set, plus what only a thread can be. */
export const ThreadConfigFile = Schema.Struct({
  ...ProjectConfigFile.fields,
  approvals: Schema.optionalKey(Schema.Struct({ mode: Schema.optionalKey(ApprovalMode), onlyReads: Schema.optionalKey(Schema.Boolean) })),
})
export type ThreadConfigFile = typeof ThreadConfigFile.Type

/**
 * An account a profile expects, by reference only: the provider's official CLI profile or a `secret:ALIAS`, never a
 * credential. `@notrecode/ai-accounts` reconciles the active profile's declarations into the account store on first use.
 */
export const ProfileAccount = Schema.Struct({
  /** `claude`, `codex`, `opencode`, `copilot` (official CLIs) or `api`. */
  provider: Schema.NonEmptyString,
  /** The account id: what `accounts.list` shows once the declaration is reconciled (adopting a login, or a new profile). */
  name: Schema.NonEmptyString,
  secret: Schema.optionalKey(SecretReference),
  note: Schema.optionalKey(Schema.String),
})
export type ProfileAccount = typeof ProfileAccount.Type

/**
 * The key one embedded snapshot is stored under: `<origin>/<name>`, two profile names. The origin is a local alias this
 * installation chose for where the snapshot came from (`team`, `phone`), never an attested identity, and the name is
 * the profile the other installation exported. A qualified `use` entry resolves against the declaring document's own
 * `imports` only, so a name here never becomes a path, a URL or a store lookup.
 */
const SnapshotKey = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9-]{0,39}$/, {
    message: 'expected "<origin>/<name>", two profile names separated by a slash, such as "team/team-default"',
  }),
)
/** How many snapshots one document may embed: a composition of more parents than this is a pack, not a profile. */
const maxImports = 16

/**
 * One profile of another installation, pinned as data: the flattened version 1 envelope `notre profiles export --resolved`
 * writes (its own settings, with every parent already applied), so booting it needs no peer, no network and no code.
 * A snapshot has no parents and no imports of its own — pins, never references — and its `name` is the key's suffix.
 */
export const ProfileSnapshot = Schema.Struct({
  format: Schema.Literal('notrecode.profile'),
  version: Schema.Literal(1),
  name: ProfileName,
  description: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(ProfileConfig),
  /** References only, exactly as a profile declares them: an account name and its provider, never a credential. */
  accounts: Schema.optionalKey(Schema.Array(ProfileAccount)),
})
export type ProfileSnapshot = typeof ProfileSnapshot.Type

/** Every snapshot one document embeds, refused when it is not a `"<origin>/<name>"` key or holds too many. */
const ProfileImports = Schema.Record(SnapshotKey, ProfileSnapshot).check(
  Schema.makeFilter((imports: { readonly [key: string]: ProfileSnapshot }) => {
    const entries = Object.entries(imports)
    if (entries.length > maxImports)
      return `at most ${maxImports} snapshots may be embedded, and this document embeds ${entries.length}: keep one profile per document`
    const mismatched = entries.filter(([key, snapshot]) => key.slice(key.indexOf('/') + 1) !== snapshot.name)
    if (mismatched.length > 0)
      return `${mismatched.map(([key, snapshot]) => `${key} holds a snapshot named ${snapshot.name}`).join(', ')}: an import key is "<origin>/<name>", so its name is the key's suffix`
    return undefined
  }),
)

/**
 * `<project>/.notrecode/profiles/<name>.json` (committed: each collaborator adds theirs) or `<home>/profiles/<name>.json`:
 * one person's settings and plugin switches, layered between the installation and the project.
 */
export const UserProfileFile = Schema.Struct({
  format: Schema.Literal('notrecode.profile'),
  version: Schema.Literal(1),
  name: ProfileName,
  description: Schema.optionalKey(Schema.String),
  /**
   * One profile this one starts from (`full`, a teammate's), whole; its own values win. Kept as-is: a document that
   * names one parent reads exactly as it always did, and composes as `use: ["full"]`.
   */
  extends: Schema.optionalKey(ProfileName),
  /**
   * The profiles this one is composed from, applied in order: `"full"`, `"web"`, or `"strict[plugins]"` for that
   * profile's plugin switches only. Later entries win, and this document's own values win over all of them. Setting both
   * `extends` and `use` is refused (one parent, or a composition, never both).
   */
  use: Schema.optionalKey(Schema.Array(ProfileExtendsEntry)),
  /**
   * The profiles of another installation this one starts from, pinned by value: `notre profiles export --resolved` of a
   * profile there, embedded under a local alias. A `use` entry `"team/team-default"` names one of them and resolves
   * against this document's map alone, so the boot works offline and never activates a peer's later change.
   */
  imports: Schema.optionalKey(ProfileImports),
  config: Schema.optionalKey(ProfileConfig),
  /** The plugin-manager packs it was built from (their plugins are already in `config`). */
  packs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /**
   * The plugin packages a surface boots or carries, by `package.json` name: a surface profile of the distribution
   * (`packages/runtime/profiles/{core,bootstrap,offline}.json`) names its set here, including packages with no built-in id.
   */
  packages: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** A docklayout preset name and a theme name the web app applies when they exist. */
  layout: Schema.optionalKey(Schema.NonEmptyString),
  theme: Schema.optionalKey(Schema.NonEmptyString),
  accounts: Schema.optionalKey(Schema.Array(ProfileAccount)),
  notes: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type UserProfileFile = typeof UserProfileFile.Type

/**
 * The format envelope every `notrecode.profile` document carries. Decoded before the document, so a version this build
 * cannot read fails with a named error and a recovery hint instead of a raw Schema message about unknown keys.
 */
export const ProfileEnvelope = Schema.Struct({
  format: Schema.Literal('notrecode.profile'),
  version: Schema.Int,
})
export type ProfileEnvelope = typeof ProfileEnvelope.Type

/**
 * The default profile this build ships, `profiles/standard.json` (the one `distribution.json` points at as `default`): a
 * `notrecode.profile` document like any other, decoded with the Schema above. It is the base of the stack — beneath the installation, every user profile and the project —
 * and it names the built-in set a release loads (`builtins.ts` reads it too). Nobody selects it, so it is not one of
 * the names `profiles.list` offers.
 */
export const distributionProfile: DistributionProfile = {
  document: Schema.decodeUnknownSync(UserProfileFile)(standardProfile),
  file: 'packages/runtime/profiles/standard.json',
}

export const ProfileSelectedBy = Schema.Literals(['invocation', 'installation-project', 'installation', 'project'])
export type ProfileSelectedBy = typeof ProfileSelectedBy.Type

/** The profile a configuration was built with, and how it was chosen. */
export const ActiveProfile = Schema.Struct({
  name: ProfileName,
  selectedBy: ProfileSelectedBy,
  /** `missing`: a default names a profile that is gone; nothing was layered. */
  source: Schema.Literals(['builtin', 'home', 'project', 'missing']),
  file: Schema.NullOr(Schema.String),
  /** The profiles it extends, nearest first. */
  chain: Schema.Array(Schema.String),
  /** Built-in ids it switches: an id this entry point does not ship is skipped instead of failing the boot. */
  builtinIds: Schema.Array(Schema.String),
})
export type ActiveProfile = typeof ActiveProfile.Type

/** `trust` in the installation file: whether a project's `.notrecode/` loads before a human grant. */
export const TrustSettings = Schema.Struct({
  /** `ask` (default) waits for `trust.grant`; `trusted` loads every project's `.notrecode/` without asking. */
  default: Schema.optionalKey(Schema.Literals(['ask', 'trusted'])),
  /** Ask again when the project's config, hooks or plugin files changed. Default true. */
  reaskOnChange: Schema.optionalKey(Schema.Boolean),
})
export type TrustSettings = typeof TrustSettings.Type

/** `<home>/config.json`: everything a project file may set, plus the settings only the installation owner may set. */
export const InstallationConfigFile = Schema.Struct({
  ...ProjectConfigFile.fields,
  /** The approval policy of this installation: the mode, the Shift+Tab cycle and its full-access rule, and auto-review. */
  approvals: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(ApprovalMode),
      cycle: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      cycleFullAccess: Schema.optionalKey(ApprovalCycleFullAccess),
      autoReview: Schema.optionalKey(Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean) })),
      presets: Schema.optionalKey(Schema.Array(ApprovalPreset)),
    }),
  ),
  /** The profile this installation uses by default, and per project (absolute path → name). `--profile` wins over both. */
  profile: Schema.optionalKey(
    Schema.Struct({
      default: Schema.optionalKey(ProfileName),
      projects: Schema.optionalKey(Schema.Record(Schema.String, ProfileName)),
    }),
  ),
  /** The `notre` CLI: what bare `notre` opens on a terminal, and whether it attaches to the shared server. */
  cli: Schema.optionalKey(CliFileSettings),
  /**
   * `notre tui`: `mouse` turns SGR mouse reporting on (the default) or off; `--mouse` / `--no-mouse` override it.
   * `statusItems` names the status items offered hidden that the status line draws anyway (`plugin-manager.sharing-mode`).
   * `composer.vim` turns on modal Vim editing in the composer (`/vim` toggles it); off by default.
   * `look` is how it draws (`TuiLook`): boxed panes by default, or one column with rules, marks and a footer.
   */
  tui: Schema.optionalKey(
    Schema.Struct({
      mouse: Schema.optionalKey(Schema.Boolean),
      statusItems: Schema.optionalKey(Schema.Array(Schema.String)),
      statusLine: Schema.optionalKey(StatusLineSetting),
      terminalTitle: Schema.optionalKey(TerminalTitleSetting),
      look: Schema.optionalKey(TuiLook),
      composer: Schema.optionalKey(Schema.Struct({ vim: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
  /** `notre assist`: `releaseBaseUrl` is where the printed one-liner downloads `notre` and where this command reads SHA256SUMS; `--release-url` wins. */
  assist: Schema.optionalKey(Schema.Struct({ releaseBaseUrl: Schema.optionalKey(Schema.NonEmptyString) })),
  participant: Schema.optionalKey(ConfiguredParticipant),
  /**
   * Whether this installation is shared with other people: `true` loads the people built-ins (members, invitations,
   * comments, shared drafts), `false` keeps it solo. Unset, `sharing.ts` reads it from what the home already holds; the
   * first Share writes `true`.
   */
  sharing: Schema.optionalKey(Schema.Boolean),
  trust: Schema.optionalKey(TrustSettings),
  plugins: Schema.optionalKey(
    Schema.Struct({
      ...ProjectPlugins.fields,
      probation: Schema.optionalKey(Schema.NullOr(Probation)),
      isolationNetwork: Schema.optionalKey(IsolationNetworkFile),
      /** Plugin history entries kept (default 200); older ones are dropped with the blobs only they used. */
      historyLimit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))),
    }),
  ),
  dataDir: Schema.optionalKey(Schema.NonEmptyString),
  sqlite: Schema.optionalKey(Schema.NonEmptyString),
  /** Keyed plans (scoped or matched contributions) each kernel generation keeps before the least recently used is dropped. Default 1024. */
  planCacheCapacity: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))),
  server: Schema.optionalKey(
    Schema.Struct({
      host: Schema.optionalKey(Schema.NonEmptyString),
      port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }))),
      /**
       * Listening on the local network, so a phone on the same Wi-Fi opens the web UI. Off by default; the pair screen's
       * LAN choice turns it on. With it on and no `server.host`, `notre serve` binds `lan.host` (default `0.0.0.0`), still
       * only with `server.tokens` set.
       */
      lan: Schema.optionalKey(
        Schema.Struct({
          enabled: Schema.optionalKey(Schema.Boolean),
          host: Schema.optionalKey(Schema.NonEmptyString),
        }),
      ),
      tokens: Schema.optionalKey(Schema.Array(ServerToken)),
      /**
       * What callers other than the installation's owner may call: operation ids and the groups `@default`, `@ui`,
       * `@admin`, `@tools` (guests and peers carry `@guest` as an extra ceiling of their own). The owner's own
       * credential — the token `notre serve` mints, and the browser sessions it signs in — reaches every operation the
       * local CLI reaches whatever this list says, so listing an id here grants it to a peer, never to the owner.
       */
      expose: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
      /** Largest transport request frame (and `POST /invoke` body) in UTF-8 bytes. Default 32 MiB (a 20 MiB attachment as base64); read when the server starts. */
      maxFrameBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_024, maximum: 64 * 1024 * 1024 }))),
      /** Invocations and streams one transport connection may run at once. Default 256; read when the server starts. */
      maxInFlight: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))),
      /**
       * How long live updates wait for others so that they travel as one message, in milliseconds. Default 30; 0 sends each
       * on its own; read when the server starts.
       */
      joinWindowMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 }))),
      /**
       * How long a `notre serve` that handed its port to a successor keeps watching it: a successor that dies before it
       * binds or within this window gives the port back to this server. Default 30 s; `NOTRECODE_SERVE_PROBATION_MS` overrides it.
       */
      probationMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 }))),
      /**
       * How long `notre serve --restart` waits for the next server to serve before it reports that the old one keeps serving,
       * in milliseconds. Default 120 000 (2 minutes); raise it on a host whose boot is slow.
       */
      restartReadyMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 3_600_000 }))),
      /**
       * How long a command waits for a `notre serve` that accepts its connection but does not answer, in milliseconds,
       * before it stops with an error. Default 120 000 (2 minutes). An operation the server runs has no limit from it.
       */
      busyWaitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 3_600_000 }))),
    }),
  ),
  /** `ALIAS → VARIABLE`. The key's `u` flag lets the pattern reach the JSON Schema, so a form keeps the value type. */
  secrets: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]+$/u)), Schema.NonEmptyString)),
  /** Live-update fan-out (`@notrecode/events-bus`): `backend: sqlite` lets every process on this home see every change. */
  events: Schema.optionalKey(EventBusSettings),
  /** The database connection: `storage.sqlite.synchronous` (`normal` by default, `full` syncs every commit), `storage.sqlite.logCopy` and `storage.sqlite.readers` (long reads in a process of their own). */
  storage: Schema.optionalKey(StorageSettings),
})
export type InstallationConfigFile = typeof InstallationConfigFile.Type

/** Keys a project file may not set: they decide who the installation is, where data lives, who may connect, and where credentials come from. */
const installationOnly = ['participant', 'sharing', 'dataDir', 'sqlite', 'planCacheCapacity', 'server', 'secrets', 'trust', 'events', 'storage'] as const

export const PluginSourceConfig = Schema.Struct({ name: Schema.String, directory: Schema.String })

/** The effective configuration: both files merged, defaults filled, paths absolute. */
export const NotrecodeConfig = Schema.Struct({
  home: Schema.String,
  project: Schema.NullOr(Schema.String),
  /** The identity local calls run as; server calls take their participant from the token that authenticated them. */
  participant: ConfiguredParticipant,
  dataDir: Schema.String,
  sqlite: Schema.String,
  planCacheCapacity: Schema.Int,
  plugins: Schema.Struct({
    load: PluginLoad,
    imports: PluginImports,
    sources: Schema.Array(PluginSourceConfig),
    historyDirectory: Schema.String,
    historyLimit: Schema.optional(Schema.Int),
    probation: Schema.NullOr(Probation),
    isolationNetwork: Schema.Struct({ denyWrapper: Schema.NullOr(Schema.Array(Schema.String)), allowUnenforced: Schema.Boolean }),
    builtin: Schema.Record(Schema.String, BuiltinSettings),
    installed: Schema.Record(Schema.String, BuiltinSettings),
  }),
  server: Schema.Struct({
    host: Schema.String,
    port: Schema.Int,
    /** `server.lan`: off with `0.0.0.0` by default; `host` above already is the address it binds. */
    lan: Schema.Struct({ enabled: Schema.Boolean, host: Schema.String }),
    tokens: Schema.Array(ServerToken),
    expose: Schema.Array(Schema.String),
    maxFrameBytes: Schema.optionalKey(Schema.Int),
    maxInFlight: Schema.optionalKey(Schema.Int),
    joinWindowMs: Schema.Int,
    probationMs: Schema.optionalKey(Schema.Int),
    /** `notre serve --restart`'s readiness wait (`server.restartReadyMs`), 120 000 by default. */
    restartReadyMs: Schema.Int,
    /** How long a command waits for a busy `notre serve` or `notre daemon` to answer (`server.busyWaitMs`), 120 000 by default. */
    busyWaitMs: Schema.Int,
  }),
  trust: Schema.Struct({ default: Schema.Literals(['ask', 'trusted']), reaskOnChange: Schema.Boolean }),
  approvals: Schema.Struct({
    mode: ApprovalMode,
    cycle: Schema.Array(Schema.NonEmptyString),
    cycleFullAccess: ApprovalCycleFullAccess,
    autoReview: Schema.Struct({ enabled: Schema.Boolean }),
    presets: Schema.Array(ApprovalPreset),
  }),
  secrets: Schema.Record(Schema.String, Schema.String),
  /** Absent: the in-process bus with its defaults. */
  events: Schema.optional(EventBusSettings),
  storage: Schema.optional(StorageSettings),
  /** The user profile laid over the installation; absent when none is selected. */
  profile: Schema.optionalKey(ActiveProfile),
  /**
   * Whether the installation shares (`sharing.ts`): the file's `sharing` once merged, the resolved answer once the
   * runtime booted. Absent: unresolved, and every people built-in keeps its shipped default.
   */
  sharing: Schema.optionalKey(Schema.Boolean),
})
export type NotrecodeConfig = typeof NotrecodeConfig.Type

/** `RuntimeConfig` holds the whole configuration here: its contract names only the fields a plugin entry reads. */
declare module '@notrecode/runtime-contracts/services' {
  interface RuntimeConfigShape extends NotrecodeConfig {}
}

/** The profile service lives in the contracts so a plugin reads it without depending on this package. */
export { RuntimeLocations, RuntimeProfile } from '@notrecode/runtime-contracts/profile'

export class InvalidConfig extends Schema.TaggedError<InvalidConfig>()('InvalidConfig', {
  file: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
  unreadable: Schema.Boolean,
}) {}

export const invalidConfig = (options: { readonly file: string | null; readonly problem: string; readonly hint: string; readonly unreadable?: boolean }) =>
  new InvalidConfig({
    file: options.file,
    hint: options.hint,
    message: `${options.file ?? 'configuration'}: ${options.problem}. ${options.hint}`,
    unreadable: options.unreadable ?? false,
  })

const defaultPort = 7340

/** The local-network settings with their defaults: off, and every IPv4 interface when on. */
const lanOf = (file: { readonly lan?: { readonly enabled?: boolean; readonly host?: string } } | undefined) => ({
  enabled: file?.lan?.enabled ?? false,
  host: file?.lan?.host ?? '0.0.0.0',
})

export class ServerBind {
  /** The address `notre serve` binds with no `--host`: `server.host`, else the LAN address when `server.lan` is on, else loopback. */
  static readonly host = (file: { readonly host?: string; readonly lan?: { readonly enabled?: boolean; readonly host?: string } } | undefined) => {
    const lan = lanOf(file)

    return file?.host ?? (lan.enabled ? lan.host : '127.0.0.1')
  }
}

/** The resolved `server` section, written field by field while it is built. */
type ServerSection = { -readonly [Key in keyof NotrecodeConfig['server']]: NotrecodeConfig['server'][Key] }

/** `server` with its defaults; the optional limits are set only when the file sets them. */
const serverSettings = (file: InstallationConfigFile['server']): NotrecodeConfig['server'] => {
  const server: ServerSection = {
    host: ServerBind.host(file),
    port: file?.port ?? defaultPort,
    lan: lanOf(file),
    tokens: file?.tokens ?? [],
    expose: file?.expose ?? [defaultExposure],
    joinWindowMs: file?.joinWindowMs ?? 30,
    restartReadyMs: file?.restartReadyMs ?? 2 * 60_000,
    busyWaitMs: file?.busyWaitMs ?? 2 * 60_000,
  }
  if (file?.maxFrameBytes !== undefined) server.maxFrameBytes = file.maxFrameBytes
  if (file?.maxInFlight !== undefined) server.maxInFlight = file.maxInFlight
  if (file?.probationMs !== undefined) server.probationMs = file.probationMs
  return server
}
/** The kernel's own default, repeated so `runtime.info` and `config.get` can show it. */
const defaultPlanCacheCapacity = 1_024

const defaultProbation = { windowSeconds: 120, maxDefects: 3 }

/** The source name of an extra plugin directory: stable, so the plugin history keeps its file keys across restarts. */
export class PluginSourceName {
  static readonly of = (directory: string) => `dir-${directory.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
}

/**
 * Merges the installation file and the project file. Pure, so the rules are testable on their own:
 *
 * 1. Scalars (`plugins.load`): the project wins.
 * 2. `plugins.builtin`: per plugin; the project's `enabled` wins, and its `config` replaces the installation's whole
 *    (plugin configs are never deep-merged, so a project cannot half-change one).
 * 3. `plugins.directories`: installation's, then project's; both default directories are always watched.
 * 4. `approvals.mode`: the stricter of the two, so a cloned repository cannot lower the owner's approvals.
 * 5. `participant`, `dataDir`, `sqlite`, `server`, `secrets`: installation only (a project file setting them is rejected).
 */
export const mergeConfig = (options: {
  readonly home: string
  readonly project: string | null
  readonly installation: InstallationConfigFile
  readonly projectFile: ProjectConfigFile
  readonly join: (...segments: ReadonlyArray<string>) => string
  readonly resolve: (base: string, target: string) => string
}): NotrecodeConfig => {
  const installation = options.installation
  const project = options.projectFile
  const dataDir = options.resolve(options.home, installation.dataDir ?? 'data')
  const root = options.project
  const perPlugin = (key: 'builtin' | 'installed') => {
    const projectEntries = project.plugins?.[key]
    const ids = new Set([...Object.keys(installation.plugins?.[key] ?? {}), ...Object.keys(projectEntries ?? {})])
    return Object.fromEntries([...ids].map(id => [id, { ...installation.plugins?.[key]?.[id], ...projectEntries?.[id] }]))
  }
  const installed = perPlugin('installed')
  const extra = (base: string, list: ReadonlyArray<string> | undefined) =>
    (list ?? []).map(directory => options.resolve(base, directory)).map(directory => ({ name: PluginSourceName.of(directory), directory }))
  const directories = [
    { name: 'installation', directory: options.join(options.home, 'plugins') },
    ...(root === null ? [] : [{ name: 'project', directory: options.join(root, '.notrecode', 'plugins') }]),
    ...extra(options.home, installation.plugins?.directories),
    ...(root === null ? [] : extra(root, project.plugins?.directories)),
    ...Object.entries(installed)
      .filter(([, settings]) => settings.enabled !== false)
      .map(([id]) => ({ name: `installed-${id}`, directory: options.join(options.home, 'plugins', id) })),
  ]
  const sources = directories.filter((entry, index) => directories.findIndex(other => other.directory === entry.directory) === index)
  // Keys are optional, never `undefined`: a key the project sets replaces the installation's, an absent one keeps it.
  const builtin = perPlugin('builtin')
  const installationMode = installation.approvals?.mode ?? 'ask'
  const projectMode = project.approvals?.mode ?? installationMode
  return {
    home: options.home,
    project: options.project,
    participant: installation.participant ?? localParticipant,
    dataDir,
    sqlite: options.resolve(dataDir, installation.sqlite ?? 'notrecode.sqlite'),
    planCacheCapacity: installation.planCacheCapacity ?? defaultPlanCacheCapacity,
    plugins: {
      load: project.plugins?.load ?? installation.plugins?.load ?? 'watch',
      imports: project.plugins?.imports ?? installation.plugins?.imports ?? 'file',
      sources,
      historyDirectory: options.join(dataDir, 'plugin-history'),
      historyLimit: installation.plugins?.historyLimit,
      probation: installation.plugins?.probation === undefined ? defaultProbation : installation.plugins.probation,
      isolationNetwork: {
        denyWrapper: installation.plugins?.isolationNetwork?.denyWrapper ?? null,
        allowUnenforced: installation.plugins?.isolationNetwork?.allowUnenforced ?? false,
      },
      builtin,
      installed,
    },
    server: serverSettings(installation.server),
    trust: { default: installation.trust?.default ?? 'ask', reaskOnChange: installation.trust?.reaskOnChange ?? true },
    approvals: {
      mode: ApprovalModes.stricter(installationMode, projectMode),
      cycle: installation.approvals?.cycle ?? [...approvalCycleDefault],
      cycleFullAccess: installation.approvals?.cycleFullAccess ?? 'started-with',
      autoReview: { enabled: installation.approvals?.autoReview?.enabled ?? false },
      presets: installation.approvals?.presets ?? [...approvalPresetDefaults],
    },
    secrets: { ...installation.secrets },
    events: installation.events,
    storage: installation.storage,
    ...(installation.sharing === undefined ? {} : { sharing: installation.sharing }),
  }
}

/** Reads one document through the store and decodes it as boot does: unknown keys rejected, forbidden keys named. */
const readDocument = Effect.fn('document read')(function* <S extends Schema.Codec<unknown, unknown>>(options: {
  readonly store: ConfigStoreShape
  readonly target: ConfigTarget
  readonly schema: S
  readonly forbidden: ReadonlyArray<string>
  readonly hint: string
}) {
  const file = options.store.location(options.target)
  const read = yield* options.store
    .read(options.target)
    .pipe(
      Effect.mapError(error =>
        error.reason === 'malformed'
          ? invalidConfig({ file, problem: error.message.replace(`${file}: `, ''), hint: error.hint, unreadable: false })
          : invalidConfig({ file, problem: error.message, hint: error.hint, unreadable: true }),
      ),
    )
  if (Option.isNone(read)) return Option.none<{ readonly raw: JsonObject; readonly value: S['Type'] }>()
  // The retired key is dropped in memory even when the file could not be rewritten (a project file never is).
  const stripped = dropRetired(read.value)
  yield* Effect.forEach(stripped.removed, line => Effect.logInfo(line), { discard: true })
  const raw = stripped.document
  const decoded = yield* decodeDocument({ file, raw, schema: options.schema, forbidden: options.forbidden, hint: options.hint })

  return Option.some({ raw, value: decoded })
})

const decodeDocument = Effect.fn('document decode')(function* <S extends Schema.Codec<unknown, unknown>>(options: {
  readonly file: string
  readonly raw: JsonObject
  readonly schema: S
  readonly forbidden: ReadonlyArray<string>
  readonly hint: string
}) {
  const raw = options.raw
  const misplaced = options.forbidden.filter(key => key in raw)
  if (misplaced.length > 0)
    return yield* invalidConfig({ file: options.file, problem: `${misplaced.join(', ')} cannot be set by a project`, hint: options.hint })
  const decoded = yield* Schema.decodeUnknownEffect(options.schema)(raw, { onExcessProperty: 'error', errors: 'all' }).pipe(
    Effect.mapError(error =>
      invalidConfig({ file: options.file, problem: error.message, hint: 'Fix or remove the reported keys; the runtime README lists every setting.' }),
    ),
  )

  return decoded
})

/**
 * Where this process keeps its installation data and which project it acts on. The home is `NOTRECODE_HOME`, else
 * `$HOME/.notrecode`. A directory whose `.notrecode/` is the installation home is not a project (`isInstallationHome`): the
 * project layer would add nothing, so discovery stops and the command runs with no project.
 */
export const runtimePaths = Effect.fn('runtime paths')(function* (options: { readonly project?: string | null | undefined } = {}) {
  const path = yield* Path.Path
  const explicit = yield* Config.option(Config.String('NOTRECODE_HOME'))
  const userHome = yield* Config.option(Config.String('HOME'))
  const home = Option.isSome(explicit)
    ? path.resolve(explicit.value)
    : Option.isSome(userHome)
      ? path.join(userHome.value, '.notrecode')
      : yield* invalidConfig({
          file: null,
          problem: 'neither NOTRECODE_HOME nor HOME is set',
          hint: 'Set NOTRECODE_HOME to the folder notrecode should keep its data in.',
        })

  if (options.project === null) return { home, project: null }
  const project = path.resolve(options.project ?? '.')
  return { home, project: (yield* isInstallationHome({ home, project })) ? null : project }
})
/**
 * Whether the project's `.notrecode/` is the installation home itself (`notre` run in `$HOME`): its config, profiles and
 * plugins already load as the installation's, and the rest is data (the database, caches, CLI profiles), so the project
 * layer adds nothing and trust reads none of it. `runtimePaths` never returns such a directory as the project. `$HOME`
 * is never a project either, even under another `NOTRECODE_HOME`: its `.notrecode/` is the default installation's data.
 */
export const isInstallationHome = Effect.fn('runtime project is home')(function* (options: { readonly home: string; readonly project: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const userHome = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const canonical = (directory: string) => fs.realPath(directory).pipe(Effect.catchTag('PlatformError', () => Effect.succeed(path.resolve(directory))))
  const own = yield* canonical(path.join(options.project, '.notrecode'))
  if (own === (yield* canonical(options.home))) return true

  return Option.isSome(userHome) && own === (yield* canonical(path.join(userHome.value, '.notrecode')))
})

/** The installation document: where it lives, what it holds (`{}` when absent) and its decoded value. */
export interface InstallationDocument {
  readonly file: string
  readonly raw: JsonObject
  readonly value: InstallationConfigFile
}

/** A store over this home's files, for callers that pass none (one-shot commands, tests of the merge). */
const defaultStore = (home: string) => ConfigStores.file({ home })

/** One rewrite of the stored loop config: the config it leaves and one log line per change. */
type LoopFold = (config: JsonObject) => { readonly config: JsonObject; readonly notes: ReadonlyArray<string> }

/**
 * The retired `agent-loop.defaultModel` folded into `agent-loop.modelRoute` (Use for new threads), the one start
 * setting: the model moves there when no route is set, and the key is dropped either way.
 */
const foldDefaultModel: LoopFold = config => {
  const model = config['defaultModel']
  if (typeof model !== 'string') return { config, notes: [] }
  const rest = Record.remove(config, 'defaultModel')
  if (config['modelRoute'] !== undefined)
    return {
      config: rest,
      notes: [`agent-loop.defaultModel (${model}) dropped: agent-loop.modelRoute (Use for new threads) is already set and is the one start setting`],
    }

  return {
    config: { ...rest, modelRoute: { model, account: null, effort: null } },
    notes: [`agent-loop.defaultModel (${model}) moved to agent-loop.modelRoute: Use for new threads is the one start setting`],
  }
}

/**
 * Every saved agent the native loop runs gets a model: one saved before a model was required runs on
 * `modellessAgentModel`. A harness's agent needs a model of its own harness's catalog, which no default here can pick:
 * `notre doctor` names one with none, and its turns are refused until it has one. `default`'s model is Use for new threads.
 */
const modellessAgent = (entry: Schema.Json) => {
  const agent = recordAt(entry)
  const named = typeof agent?.['model'] === 'string' && agent['model'] !== ''

  return agent === undefined || named || agent['id'] === 'default' || agent['harness'] !== undefined ? undefined : agent
}

const modelAgents: LoopFold = config => {
  const agents = config['agents']
  if (!Array.isArray(agents)) return { config, notes: [] }
  const notes = agents.flatMap(entry => {
    const agent = modellessAgent(entry)
    return agent === undefined ? [] : [`agent @${String(agent['id'])} had no model: it now runs on ${modellessAgentModel} (change it with notre agents save)`]
  })
  if (notes.length === 0) return { config, notes }
  const next = agents.map(entry => {
    const agent = modellessAgent(entry)
    return agent === undefined ? entry : { ...agent, model: modellessAgentModel }
  })

  return { config: { ...config, agents: next }, notes }
}

/** The installation document with every retired or incomplete loop setting rewritten, `undefined` when nothing changed. */
const migrateLoopConfig = (raw: JsonObject) => {
  const plugins = recordAt(raw['plugins'])
  const builtin = recordAt(plugins?.['builtin'])
  const loop = recordAt(builtin?.['agent-loop'])
  const config = recordAt(loop?.['config'])
  if (plugins === undefined || builtin === undefined || loop === undefined || config === undefined) return undefined
  const folded = [foldDefaultModel, modelAgents].reduce(
    (done: { readonly config: JsonObject; readonly notes: ReadonlyArray<string> }, fold) => {
      const step = fold(done.config)
      return { config: step.config, notes: [...done.notes, ...step.notes] }
    },
    { config, notes: [] },
  )
  if (folded.notes.length === 0) return undefined
  const document: JsonObject = { ...raw, plugins: { ...plugins, builtin: { ...builtin, 'agent-loop': { ...loop, config: folded.config } } } }

  return { document, notes: folded.notes }
}

/**
 * Settings a start drops from a saved document because they were retired (exception to "no compatibility code" until the
 * first public release: a saved value stopped every command and nothing could remove it). One entry per retired thing; `line`
 * is what the start logs when it drops it. With `field`, only that setting of the plugin goes; without it, the whole
 * `plugins.builtin.<plugin>` entry goes, whatever its value. An id that is not in this list is never dropped here.
 */
const retiredSettings: ReadonlyArray<{ readonly plugin: string; readonly field?: string; readonly line: string }> = [
  {
    plugin: 'web',
    field: 'draftNames',
    line: 'web.draftNames removed: names in drafts is now a plugin, off by default; enable it with `notre plugins enable draft-names`',
  },
  { plugin: 'dsh-compat', line: 'dsh-compat removed: the DSH plugin loader no longer exists, so its saved settings were taken out' },
  { plugin: 'cache', line: 'cache removed: the result cache plugin no longer exists, so its saved settings were taken out' },
]

/**
 * Takes every retired thing out of a document whose settings sit under `container` (`config.json`, a profile's `config`).
 * Every other key stays, and every other plugin stays. `removed` lists the log line of each dropped thing, in the order of
 * `retiredSettings`.
 */
const dropRetired = (container: JsonObject): { readonly document: JsonObject; readonly removed: ReadonlyArray<string> } => {
  return retiredSettings.reduce<{ readonly document: JsonObject; readonly removed: ReadonlyArray<string> }>(
    (acc, setting) => {
      const plugins = recordAt(acc.document['plugins'])
      const builtin = recordAt(plugins?.['builtin'])
      if (plugins === undefined || builtin === undefined) return acc
      if (setting.field === undefined) {
        if (!(setting.plugin in builtin)) return acc
        return {
          document: { ...acc.document, plugins: { ...plugins, builtin: Record.remove(builtin, setting.plugin) } },
          removed: [...acc.removed, setting.line],
        }
      }
      const plugin = recordAt(builtin[setting.plugin])
      const config = recordAt(plugin?.['config'])
      if (plugin === undefined || config === undefined || !(setting.field in config)) return acc
      const kept = Record.remove(config, setting.field)
      const next = { ...acc.document, plugins: { ...plugins, builtin: { ...builtin, [setting.plugin]: { ...plugin, config: kept } } } }
      return { document: next, removed: [...acc.removed, setting.line] }
    },
    { document: container, removed: [] },
  )
}

/** Rewrites a stored installation document that still carries a retired or incomplete setting, once, before it is decoded. */
const migrateRetiredSettings = Effect.fn('runtime config retired settings')(
  function* (options: { readonly store: ConfigStoreShape; readonly target: ConfigTarget }) {
    const raw = yield* options.store.read(options.target)
    if (Option.isNone(raw)) return
    const dropped = dropRetired(raw.value)
    const loop = migrateLoopConfig(dropped.document)
    if (dropped.removed.length === 0 && loop === undefined) return
    const document = loop?.document ?? dropped.document
    yield* options.store.write(options.target, document)
    // The file is rewritten, so the line is said once, at WARN: a command shows WARN and above, INFO never reaches a person.
    yield* Effect.forEach(dropped.removed, line => Effect.logWarning(line), { discard: true })
    yield* Effect.forEach(loop?.notes ?? [], note => Effect.logInfo(note), { discard: true })
  },
  Effect.catchCause(cause => Effect.logWarning('the stored settings could not be rewritten; this start uses them in memory', cause)),
)

/**
 * Decodes the installation document once. The runtime reads it before deciding whether the project document may load,
 * so it can pass the decoded value to `loadConfig` instead of reading it twice. `store` defaults to `<home>/config.json`.
 */
export const loadInstallation = Effect.fn('runtime installation config')(function* (options: { readonly home: string; readonly store?: ConfigStoreShape }) {
  const store = options.store ?? (yield* defaultStore(options.home))
  const target: ConfigTarget = { scope: 'installation' }
  yield* migrateRetiredSettings({ store, target })
  const read = yield* readDocument({ store, target, schema: InstallationConfigFile, forbidden: [], hint: '' })

  return Option.match(read, {
    onNone: (): InstallationDocument => ({ file: store.location(target), raw: {}, value: {} }),
    onSome: (document): InstallationDocument => ({ file: store.location(target), raw: document.raw, value: document.value }),
  })
})

/** Every profile name the home, the project (when it loads) and the built-ins offer, sorted. */
const profileNames = Effect.fn('profile names')(function* (options: { readonly store: ConfigStoreShape; readonly project: string | null }) {
  const home = yield* options.store.listProfiles({ project: null })
  const project = options.project === null ? [] : yield* options.store.listProfiles({ project: options.project })

  return [...new Set([...UserProfiles.reserved, ...home, ...project])].toSorted()
})

/** What a refused shared profile says at boot, by kind: the message names the setting it found. */
const sharedProfileProblemText = (problem: SharedProfileProblem) => {
  switch (problem.kind) {
    case 'accounts':
      return `a profile committed in a project carries accounts${problem.path === 'accounts' ? '' : ` (${problem.path})`}`
    case 'secret':
      return `a profile committed in a project carries a secret reference at ${problem.path}`
    case 'model':
      return `a profile committed in a project chooses a model at ${problem.path}`
    case 'machine-path':
      return `a profile committed in a project names a machine path at ${problem.path} (${problem.value ?? ''})`
  }
}

/** What a refused shared profile says next, by kind: the same-named home profile that may carry it instead. */
const sharedProfileProblemHint = (problem: SharedProfileProblem, name: string) => {
  const home = `<home>/profiles/${name}.json`
  switch (problem.kind) {
    case 'accounts':
      return `A shared profile never carries accounts: move them to ${home}, which layers over this one, and keep the committed file to settings and plugin switches.`
    case 'secret':
      return `A shared profile never names a person's secrets: move that setting to ${home}, which layers over this one.`
    case 'model':
      return `A shared profile never chooses a person's models: move that setting to ${home}, which layers over this one.`
    case 'machine-path':
      return `A shared profile never names one machine's files: use a command name or a path inside the project, or move that setting to ${home}, which layers over this one.`
  }
}

/**
 * One stored profile document, decoded as boot decodes it; its `name` must match the name it is stored under. A project
 * profile is shared with every collaborator, so it carries settings only, never a person's accounts, secrets, models or
 * machine paths (`sharedProfileProblem`).
 */
const readProfile = Effect.fn('profile read')(function* (options: {
  readonly store: ConfigStoreShape
  readonly where: 'home' | 'project'
  readonly project: string | null
  readonly name: string
}) {
  if (options.where === 'project' && options.project === null) return Option.none<{ readonly document: UserProfileFile; readonly file: string }>()
  const target: ConfigTarget = { scope: 'profile', name: options.name, project: options.where === 'home' ? null : options.project }
  const file = options.store.location(target)
  const raw = yield* options.store
    .read(target)
    .pipe(Effect.mapError(error => invalidConfig({ file, problem: error.message, hint: error.hint, unreadable: error.reason !== 'malformed' })))
  if (Option.isNone(raw)) return Option.none<{ readonly document: UserProfileFile; readonly file: string }>()
  // The envelope first: a version this build cannot read is a named problem with a next step, not an unknown-key error.
  const envelope = Option.getOrUndefined(Schema.decodeUnknownOption(ProfileEnvelope)(raw.value))
  if (envelope !== undefined && envelope.version !== 1)
    return yield* new ProfileVersionUnsupported({
      file,
      version: String(envelope.version),
      message: `${file} is a version ${envelope.version} notrecode.profile; this notrecode reads version 1`,
      hint: 'Update NOTREcode (`notre update`), or ask whoever shared it for a version 1 `notre profiles export`.',
    })
  if (envelope === undefined && 'format' in raw.value && raw.value['format'] !== 'notrecode.profile')
    return yield* new ProfileVersionUnsupported({
      file,
      version: JSON.stringify(raw.value['format']),
      message: `${file} is not a notrecode.profile document`,
      hint: 'Write `"format": "notrecode.profile"` and `"version": 1`, or import the file with `notre profiles import`.',
    })
  // A home profile is rewritten without the retired key; a project's profile is cleaned in memory only (it may be committed).
  const config = recordAt(raw.value['config'])
  const stripped = config === undefined ? undefined : dropRetired(config)
  const removed = stripped?.removed ?? []
  const document: JsonObject = stripped !== undefined && removed.length > 0 ? { ...raw.value, config: stripped.document } : raw.value
  if (removed.length > 0) {
    // A home profile is rewritten, so its line is WARN (what a command shows). A project's profile is cleaned in memory only and
    // says so at INFO: a WARN there would repeat on every command in that project.
    const say = options.where === 'home' ? Effect.logWarning : Effect.logInfo
    yield* Effect.forEach(removed, line => say(line), { discard: true })
    if (options.where === 'home')
      yield* options.store
        .write({ scope: 'profile', name: options.name, project: null }, document)
        .pipe(Effect.catchCause(cause => Effect.logWarning('a stored profile could not be rewritten; this start uses it in memory', cause)))
  }
  const decoded = yield* decodeDocument({ file, raw: document, schema: UserProfileFile, forbidden: [], hint: '' })
  if (decoded.name !== options.name)
    return yield* invalidConfig({
      file,
      problem: `it is stored as ${options.name} but names itself ${decoded.name}`,
      hint: `Rename the file or set "name": "${options.name}".`,
    })
  if (options.where === 'project') {
    const problem = sharedProfileProblem({ document: decoded, project: options.project })
    if (problem !== undefined)
      return yield* invalidConfig({ file, problem: sharedProfileProblemText(problem), hint: sharedProfileProblemHint(problem, options.name) })
  }

  return Option.some({ document: decoded, file })
})

/**
 * The user profile this load applies (`UserProfiles.select`), with its `extends` chain: `--profile` / `NOTRECODE_PROFILE`
 * (`requested`), else the installation's choice for the project, its default, then the project's suggestion. `project`
 * is `null` when the project does not load: an untrusted repository's profiles are never read. `null` when none is selected.
 */
const loadProfile = Effect.fn('runtime profile load')(function* (options: {
  readonly store: ConfigStoreShape
  readonly project: string | null
  readonly installation: InstallationConfigFile
  readonly projectFile: ProjectConfigFile
  readonly requested?: string | undefined
  /** False when this load was asked for no project at all: a profile it cannot find is `missing`, not an error. */
  readonly strict?: boolean
  /** The project exists but is not trusted: its profiles are not read, and the hint says how to load them. */
  readonly untrustedProject?: string | null
}) {
  const requested = options.requested ?? Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_PROFILE')))
  const selection = UserProfiles.select({ requested, installation: options.installation, project: options.project, projectFile: options.projectFile })
  if (selection === null) return null
  if (!Schema.is(ProfileName)(selection.name))
    return yield* invalidConfig({
      file: null,
      problem: `${JSON.stringify(selection.name)} is not a profile name`,
      hint: 'Profile names are lower-case letters, digits and dashes (`notre profiles list` shows them).',
    })
  return yield* UserProfiles.resolve({
    name: selection.name,
    selectedBy: selection.selectedBy,
    read: (where, name) => readProfile({ store: options.store, where, project: options.project, name }),
    available: profileNames({ store: options.store, project: options.project }).pipe(
      Effect.mapError(error => invalidConfig({ file: error.location, problem: error.message, hint: error.hint, unreadable: error.reason !== 'malformed' })),
    ),
    distributionFile: distributionProfile.file,
    ...(options.strict === undefined ? {} : { strict: options.strict }),
  }).pipe(
    Effect.catchTags({
      UserProfileProblem: problem =>
        Effect.fail(
          invalidConfig({
            file: null,
            problem: problem.message,
            hint:
              options.untrustedProject === undefined || options.untrustedProject === null
                ? problem.hint
                : `${options.untrustedProject} is not trusted, so its .notrecode/profiles are not read: \`notre trust\` loads them. ${problem.hint}`,
          }),
        ),
      // A composition problem already reads in a person's words: the boot keeps its message and hint, so a broken
      // `use` reaches `notre doctor` and the CLI as one `config_invalid` failure with the same next step.
      ProfileCycle: problem => Effect.fail(invalidConfig({ file: null, problem: problem.message, hint: problem.hint })),
      ProfileMissing: problem => Effect.fail(invalidConfig({ file: null, problem: problem.message, hint: problem.hint })),
      ProfileOverlayIncomplete: problem => Effect.fail(invalidConfig({ file: null, problem: problem.message, hint: problem.hint })),
      ProfileVersionUnsupported: problem => Effect.fail(invalidConfig({ file: problem.file, problem: problem.message, hint: problem.hint })),
    }),
  )
})

/** The effective configuration plus the raw documents it came from (what `config.resolve` names as the source). */
export interface LoadedConfig {
  readonly config: NotrecodeConfig
  readonly installation: InstallationDocument
  /** `null` without a project, or when the project is not loaded (untrusted). */
  readonly project: { readonly file: string; readonly raw: JsonObject } | null
  /** The user profile laid over the installation, or `null`. */
  readonly profile: ResolvedProfile | null
}

/**
 * Reads the installation and project documents through `store` (default: the files under the home and the project),
 * decodes each once and merges them (`mergeConfig`). A missing document means defaults. `includeProject: false` never
 * reads the project document (its `.notrecode/` is untrusted); the config still names the project, with installation
 * settings only. `safe: true` is the recovery boot: no user profile and no project document, so neither a broken profile
 * nor a broken project config can stop the process.
 */
const loadConfigLayers = Effect.fn('runtime config load')(function* (
  options: {
    readonly project?: string | null | undefined
    /** A preloaded installation document: the runtime decodes it once to resolve project trust before `.notrecode/` may load. */
    readonly installation?: InstallationDocument
    /** Default true. False skips the project document entirely. */
    readonly includeProject?: boolean
    readonly store?: ConfigStoreShape
    /** A profile name this load must use (`--profile`); default `NOTRECODE_PROFILE`, then the configured choice. */
    readonly profile?: string | undefined
    /** The recovery boot (`notre --safe`, `NOTRECODE_SAFE=1`): skip the user profile and the project document entirely. */
    readonly safe?: boolean
  } = {},
) {
  const path = yield* Path.Path
  const paths = yield* runtimePaths({ project: options.project })
  const store = options.store ?? (yield* defaultStore(paths.home))
  const installation = options.installation ?? (yield* loadInstallation({ home: paths.home, store }))
  const includeProject = (options.includeProject ?? true) && options.safe !== true
  const projectTarget: ConfigTarget | null = paths.project === null || !includeProject ? null : { scope: 'project', project: paths.project }
  const projectDocument =
    projectTarget === null
      ? Option.none()
      : yield* readDocument({
          store,
          target: projectTarget,
          schema: ProjectConfigFile,
          forbidden: installationOnly,
          hint: `Move them to ${installation.file}: where data lives, who may connect and where secrets come from belong to the installation owner.`,
        })
  const projectFile = Option.match(projectDocument, { onNone: (): ProjectConfigFile => ({}), onSome: document => document.value })
  const profile =
    options.safe === true
      ? null
      : yield* loadProfile({
          store,
          project: projectTarget === null ? null : paths.project,
          installation: installation.value,
          projectFile,
          requested: options.profile,
          strict: paths.project !== null,
          untrustedProject: includeProject ? null : paths.project,
        })
  const merged = {
    ...mergeConfig({
      home: paths.home,
      project: includeProject ? paths.project : null,
      installation: UserProfiles.overlay({ installation: installation.value, distribution: distributionProfile, profile }),
      projectFile,
      join: (...segments) => path.join(...segments),
      resolve: (base, target) => path.resolve(base, target),
    }),
    project: paths.project,
    ...(profile === null ? {} : { profile: profile.active }),
  }
  const loaded: LoadedConfig = {
    config: merged,
    installation,
    project:
      projectTarget === null
        ? null
        : { file: store.location(projectTarget), raw: Option.match(projectDocument, { onNone: (): JsonObject => ({}), onSome: document => document.raw }) },
    profile,
  }

  return loaded
})

/** `ConfigLayers.load` without the raw documents: the effective configuration only. */
export const loadConfig = Effect.fn('runtime config effective')(function* (options: Parameters<typeof loadConfigLayers>[0] = {}) {
  return (yield* loadConfigLayers(options)).config
})

/** Loading with the raw documents kept, for the runtime's live state and `config.resolve` provenance. */
export class ConfigLayers {
  static readonly load = loadConfigLayers
  /** The selected profile alone, for `profiles.*` and `config.get` provenance. */
  static readonly profile = loadProfile
  static readonly readProfile = readProfile
  static readonly profileNames = profileNames
}
