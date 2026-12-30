import { ApprovalModes, approvalModes, type ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import { Effect, Option, Record, Result, Schema } from 'effect'
import { ProfileParts } from './profile-parts.ts'
import { teamBuiltins } from './profile-sets.ts'
import { sharedProfileProblem } from './shared-profile.ts'
import type {
  ActiveProfile,
  InstallationConfigFile,
  ProfileAccount,
  ProfileConfig,
  ProfilePart,
  ProfileSelectedBy,
  ProfileSnapshot,
  ProjectConfigFile,
  UserProfileFile,
} from './config.ts'

/**
 * Named user profiles (`notre --profile mine`): a shareable set of config values and plugin switches layered between the
 * installation and the project (defaults → installation → profile → project → thread). A profile committed in a project
 * is the shared base; a same-named profile in the home lays the person's own settings (accounts included) over it, never
 * the other way around. Not the runtime's deployment profiles (`local`, `server`, `worker` in `profiles.ts`), which
 * decide how a process is built, not what a person turns on.
 *
 * Only types come from `config.ts`, so `config.ts` can call these without a module cycle.
 */

/** Why a requested profile could not be used, with what to do instead. */
export class UserProfileProblem extends Schema.TaggedError<UserProfileProblem>()('UserProfileProblem', {
  profile: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A `use` composition that loops, or nests deeper than `maxDepth`; `path` is the walk that closed it. */
export class ProfileCycle extends Schema.TaggedError<ProfileCycle>()('ProfileCycle', {
  profile: Schema.String,
  path: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A `use` entry naming a profile this home, project and build do not offer. */
export class ProfileMissing extends Schema.TaggedError<ProfileMissing>()('ProfileMissing', {
  profile: Schema.String,
  missing: Schema.String,
  available: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A profile document whose `format` or `version` this build cannot read. */
export class ProfileVersionUnsupported extends Schema.TaggedError<ProfileVersionUnsupported>()('ProfileVersionUnsupported', {
  file: Schema.NullOr(Schema.String),
  version: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * A `use` a reader cannot honour without guessing: an unknown part, a part the entry never sets, or both `extends` and
 * `use` on one document. Named apart from a decode error so the hint says what to write instead.
 */
export class ProfileOverlayIncomplete extends Schema.TaggedError<ProfileOverlayIncomplete>()('ProfileOverlayIncomplete', {
  profile: Schema.String,
  entry: Schema.String,
  parts: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Every way a profile composition can be refused, so an entry point decides which tag it surfaces. */
export const UserProfileFailure = Schema.Union([UserProfileProblem, ProfileCycle, ProfileMissing, ProfileVersionUnsupported, ProfileOverlayIncomplete])
export type UserProfileFailure = typeof UserProfileFailure.Type

/**
 * Built-in profiles every installation has; their names are reserved. `minimal` is also the solo set's name (multiplayer
 * M61): `sharing.status` says it for a solo home that selected no profile, and `sharing.stop` returns there, without
 * writing it, so an installation that never chose a profile reads the same file as before.
 */
const minimal: UserProfileFile = {
  format: 'notrecode.profile',
  version: 1,
  name: 'minimal',
  description:
    'The defaults: only what every installation runs (threads, runs, the inbox, MCP, goals, reviews…), solo until the first Share enables the people plugins. Changes nothing.',
}

/**
 * Every first-party built-in that is safe to turn on for one person on one machine. Left out on purpose: plugins that
 * open the installation to others or the network (relay, members, discovery, pools, drafts), run foreign code
 * (external-hooks), watch remote services on their own (pr-steward, watchtower), read other tools' files
 * (sessions), and the capability built-ins each `notre` command already turns on when it needs them (models, tools, agent-loop…).
 */
const fullBuiltins = ['tracing', 'budgets', 'backlog', 'task-collab', 'prompt-stash', 'policies', 'references', 'agent-plan'] as const

const full: UserProfileFile = {
  format: 'notrecode.profile',
  version: 1,
  name: 'full',
  description:
    'Every first-party plugin that makes sense for one person: tracing, budgets, the backlog, task collaboration, prompts, policies, references and agent plans.',
  config: { plugins: { builtin: Object.fromEntries(fullBuiltins.map(id => [id, { enabled: true }])) } },
}

/** The team profile: its set is `teamBuiltins`, declared with the solo set in `./profile-sets.ts` (M55). */
const team: UserProfileFile = {
  format: 'notrecode.profile',
  version: 1,
  name: 'team',
  description:
    'Sharing with a team: sign-in, members, invitations, comments, presence and multiplayer, with their default permissions (you own the installation, other people’s agent turns ask first).',
  config: { plugins: { builtin: Object.fromEntries(teamBuiltins.map(id => [id, { enabled: true }])) } },
}

const builtinProfiles: ReadonlyArray<UserProfileFile> = [minimal, full, team]

/** Where a profile document was found: the distribution's default is a layer, never a lookup result. */
export interface ProfileDocument {
  readonly document: UserProfileFile
  readonly source: 'builtin' | 'home' | 'project'
  /** The file (or store key) it was read from; `null` for a built-in. */
  readonly file: string | null
  /**
   * The `use` key that named it, when that is not its own name: `team/team-default` for a snapshot another document
   * embedded (the key names the declaring file's alias, so `home/team-default` and `project/team-default` stay apart).
   */
  readonly key?: string
}

/** The name a document answers to in a composition, for dedup and for what a reader sees: its key, else its own name. */
const keyOf = (document: ProfileDocument) => document.key ?? document.document.name

/** Whether a `use` entry names an embedded snapshot (`team/team-default`) instead of a profile a store may hold. */
const isQualifiedEntry = (name: string) => name.includes('/')

/** A profile document's fields, writable while a document is being assembled (`optionalKey` fields are omitted, not undefined). */
type BuiltProfileDocument = { -readonly [K in keyof UserProfileFile]: UserProfileFile[K] }

/**
 * An embedded snapshot as the document a composition applies: the flattened envelope, with no parents and no imports
 * of its own, so it contributes exactly the settings it pinned and nothing else can be resolved through it.
 */
const snapshotDocument = (snapshot: ProfileSnapshot): UserProfileFile => {
  const document: BuiltProfileDocument = { format: 'notrecode.profile', version: 1, name: snapshot.name }
  if (snapshot.description !== undefined) document.description = snapshot.description
  if (snapshot.config !== undefined) document.config = snapshot.config
  if (snapshot.accounts !== undefined) document.accounts = snapshot.accounts
  return document
}

/** One document that went into the effective settings: a same-named home profile lays over the project's copy. */
interface ProfileLayerRef {
  readonly source: 'builtin' | 'home' | 'project' | 'distribution'
  readonly file: string | null
}

/**
 * One profile document that contributed settings, in the order it applied: what a `use` composition adds over a single
 * `extends`. `parts` is what the document contributed (`plugins`, `approvals`, `accounts`); `via` names the entry that
 * asked for it (`mine` for the profile itself, `full[plugins]` for a narrowed parent), so `profiles.get` can show which
 * layer gave what.
 */
export interface ProfileContribution {
  readonly profile: string
  readonly source: 'builtin' | 'home' | 'project'
  readonly file: string | null
  readonly parts: ReadonlyArray<ProfilePart>
  readonly via: string
  /** 1-based position in the composition, so a reader can see what applied over what. */
  readonly order: number
}

/** The default profile a build ships (`profiles/standard.json`), and where it lives: the base of every layering. */
export interface DistributionProfile {
  readonly document: UserProfileFile
  readonly file: string
}

/** A profile with its `extends` chain applied: what the boot overlays on the installation. */
export interface ResolvedProfile {
  readonly active: ActiveProfile
  readonly config: ProfileConfig
  /** The profile itself (not its parents): description, packs, layout, theme, accounts, notes. */
  readonly document: UserProfileFile
  /** Every document whose settings apply, base first: the distribution's default, then a same-named home over the project. */
  readonly layers: ReadonlyArray<ProfileLayerRef>
  /**
   * The accounts the profile declares, from every document in the chain (a nearer document wins on the same name). They
   * are references only: the accounts plugin reconciles them into the store on first use (adopting a detected official
   * CLI login, or creating the account's own profile directory), never reading a token.
   */
  readonly accounts: ReadonlyArray<ProfileAccount>
  /**
   * Every profile document that contributed, in the order it applied (`extends`/`use` parents first, the profile last),
   * with the parts each one gave. `layers` names the files; this says what each one changed, which is how `profiles.get`
   * shows a composition.
   */
  readonly contributions: ReadonlyArray<ProfileContribution>
  /** The documents of the chain that name built-in plugin ids, base first: where a leftover built-in entry is stored. */
  readonly builtinDocuments: ReadonlyArray<ProfileBuiltinDocument>
}

/** One profile document of the chain and the built-in plugin ids it names under `plugins.builtin`. */
interface ProfileBuiltinDocument {
  readonly profile: string
  readonly file: string | null
  readonly ids: ReadonlyArray<string>
}

/** Which settings one `use` entry asked for: all three parts, or the ones in brackets. */
const allParts: ReadonlyArray<ProfilePart> = [...ProfileParts.literals]

/** One `use` entry, split: the profile it names, and the parts in brackets (`null` means all of them). */
export interface ProfileExtendsRef {
  readonly name: string
  readonly parts: ReadonlyArray<string> | null
}

/** `"full"` or `"full[plugins,approvals]"`: the name, and the parts it narrows to. */
export const parseExtendsEntry = (entry: string): ProfileExtendsRef => {
  const open = entry.indexOf('[')
  if (open < 0) return { name: entry.trim(), parts: null }
  const name = entry.slice(0, open).trim()
  const inside = entry.slice(open + 1, entry.endsWith(']') ? -1 : undefined)
  return {
    name,
    parts: inside
      .split(',')
      .map(part => part.trim())
      .filter(part => part !== ''),
  }
}

/** How a composition reads in one line: `full + web[plugins]`, what `profiles.list` shows. */
export const describeComposition = (document: UserProfileFile): string | null => {
  const entries = document.use ?? (document.extends === undefined ? [] : [document.extends])
  return entries.length === 0 ? null : entries.join(' + ')
}

/** Whether a string names a part of a profile: the one narrowing every part filter goes through. */
const isPart = (value: string): value is ProfilePart => allParts.some(part => part === value)

/** Whether one document actually sets that part, which a bracketed entry requires. */
const setsPart = (options: { readonly document: UserProfileFile; readonly part: ProfilePart }) => {
  if (options.part === 'plugins') return options.document.config?.plugins !== undefined
  if (options.part === 'approvals') return options.document.config?.approvals !== undefined
  return (options.document.accounts?.length ?? 0) > 0
}

/**
 * The parts one entry keeps, refusing an unknown part or one the document never sets (a partial overlay nobody can
 * honour). Pure and exported: `profiles.import` previews a `use` with the same rules boot applies.
 */
const partsOf = Effect.fn('parts of')(function* (options: {
  readonly profile: string
  readonly entry: string
  readonly document: UserProfileFile
  readonly parts: ReadonlyArray<string> | null
}): Effect.fn.Return<ReadonlyArray<ProfilePart>, ProfileOverlayIncomplete> {
  if (options.parts === null) return allParts
  const unknown = options.parts.filter(part => !isPart(part))
  if (unknown.length > 0)
    return yield* new ProfileOverlayIncomplete({
      profile: options.profile,
      entry: options.entry,
      parts: [...options.parts],
      message: `${options.entry}: ${unknown.join(', ')} is not a part of a profile`,
      hint: `A profile contributes ${allParts.join(', ')}: write \`${parseExtendsEntry(options.entry).name}[${allParts.join(',')}]\`, or drop the brackets to take all of it.`,
    })
  const named = options.parts.filter(isPart)
  const unset = named.filter(part => !setsPart({ document: options.document, part }))
  if (unset.length > 0) {
    // What it does define decides the fix: naming a part it never sets is one bracket away from the entry that works.
    const defined = allParts.filter(part => setsPart({ document: options.document, part }))
    return yield* new ProfileOverlayIncomplete({
      profile: options.profile,
      entry: options.entry,
      parts: [...named],
      message: `${parseExtendsEntry(options.entry).name} sets no ${unset.join(', ')}, so ${options.entry} has nothing to take`,
      hint:
        defined.length === 0
          ? `${parseExtendsEntry(options.entry).name} sets nothing a profile contributes (${allParts.join(', ')}): drop the entry.`
          : `Keep only what it defines (${defined.join(', ')}), or drop the brackets to take all of it.`,
    })
  }

  return named
})

/** One entry's parts, parsed and validated against the document it names. */
const partsFor = (options: { readonly profile: string; readonly entry: string; readonly document: UserProfileFile }) =>
  partsOf({ profile: options.profile, entry: options.entry, document: options.document, parts: parseExtendsEntry(options.entry).parts })

/** A profile config being built: the contract's fields, writable while one document's parts are collected. */
type BuiltProfileConfig = { -readonly [K in keyof ProfileConfig]: ProfileConfig[K] }

/** One document's contribution, narrowed to `parts`. */
const contribute = (options: { readonly document: UserProfileFile; readonly parts: ReadonlyArray<ProfilePart> }): ProfileConfig => {
  const config = options.document.config
  const contribution: BuiltProfileConfig = {}
  const plugins = config?.plugins
  if (options.parts.includes('plugins') && plugins !== undefined) contribution.plugins = plugins
  const mode = options.parts.includes('approvals') ? config?.approvals?.mode : undefined
  if (mode !== undefined) contribution.approvals = { mode }
  return contribution
}

/** The accounts one document declares, when its entry took `accounts` at all. */
const accountsOf = (options: { readonly document: UserProfileFile; readonly parts: ReadonlyArray<ProfilePart> }): ReadonlyArray<ProfileAccount> =>
  options.parts.includes('accounts') ? (options.document.accounts ?? []) : []

/**
 * Which profile applies, strongest first: `--profile` (or `NOTRECODE_PROFILE`), the installation's choice for this
 * project, the installation default, then the project's suggestion (`.notrecode/config.json` `profile.default`). A
 * person's own choice always beats what a repository suggests.
 */
const select = (options: {
  readonly requested: string | undefined
  readonly installation: InstallationConfigFile
  readonly project: string | null
  readonly projectFile: ProjectConfigFile
}): { readonly name: string; readonly selectedBy: ProfileSelectedBy } | null => {
  if (options.requested !== undefined && options.requested !== '') return { name: options.requested, selectedBy: 'invocation' }
  const forProject = options.project === null ? undefined : options.installation.profile?.projects?.[options.project]
  if (forProject !== undefined) return { name: forProject, selectedBy: 'installation-project' }
  const fallback = options.installation.profile?.default
  if (fallback !== undefined) return { name: fallback, selectedBy: 'installation' }
  const suggested = options.projectFile.profile?.default
  if (suggested !== undefined) return { name: suggested, selectedBy: 'project' }
  return null
}

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))
/** Names the plain object type: what `Schema.is` narrows to is an intersection, which cannot be spread. */
const isRecord = (value: Schema.Json | undefined): value is Schema.JsonObject => isJsonObject(value)

type PluginEntry = { readonly enabled?: boolean; readonly config?: Schema.Json }

/**
 * One plugin's entry over the weaker one. Its `config` merges by top-level field, the unit a settings key names, so a
 * profile that sets `web.threadMarks` leaves the installation's `web.theme` in use. A field's own value is replaced whole.
 */
const entryOver = <Entry extends PluginEntry>(parent: Entry | undefined, child: Entry): Entry => {
  const merged = { ...parent, ...child }
  const under: Schema.Json | undefined = parent?.config
  const over: Schema.Json | undefined = child.config
  return isRecord(under) && isRecord(over) ? { ...merged, config: { ...under, ...over } } : merged
}

/**
 * `child` over `parent`: a plugin's `enabled` wins and its `config` changes only the fields it names (`entryOver`),
 * directories add up, `load` and `approvals.mode` are replaced (both come from the same person). A project is stricter:
 * `mergeConfig` replaces a plugin's `config` whole.
 */
const layer = (parent: ProfileConfig, child: ProfileConfig): ProfileConfig => {
  const builtin = { ...parent.plugins?.builtin }
  for (const [id, settings] of Object.entries(child.plugins?.builtin ?? {})) builtin[id] = entryOver(builtin[id], settings)
  const installed = { ...parent.plugins?.installed }
  for (const [id, settings] of Object.entries(child.plugins?.installed ?? {})) installed[id] = entryOver(installed[id], settings)
  const directories = [...(parent.plugins?.directories ?? []), ...(child.plugins?.directories ?? [])]
  const load = child.plugins?.load ?? parent.plugins?.load
  const mode = child.approvals?.mode ?? parent.approvals?.mode
  const plugins = {
    ...(Object.keys(builtin).length === 0 ? {} : { builtin }),
    ...(Object.keys(installed).length === 0 ? {} : { installed }),
    ...(directories.length === 0 ? {} : { directories }),
    ...(load === undefined ? {} : { load }),
  }
  return {
    ...(Object.keys(plugins).length === 0 ? {} : { plugins }),
    ...(mode === undefined ? {} : { approvals: { mode } }),
  }
}

const maxDepth = 8

/**
 * Finds `name` (the home first, so a repository cannot shadow a person's own profile, then the project, then the
 * built-ins) and applies its `extends` chain. A home profile and a project profile of the same name stack: the
 * committed settings apply first, the personal ones over them, so collaborators share the base and each keeps their
 * accounts, theme and overrides at home. A name nobody has fails when this invocation asked for it (`--profile`,
 * `NOTRECODE_PROFILE`); a stale default only reports `source: 'missing'`, so one deleted file never stops every boot.
 */
const resolve = Effect.fn('runtime resolve')(function* <E, R>(options: {
  readonly name: string
  readonly selectedBy: ProfileSelectedBy
  /** Reads `<home>/profiles/<name>.json` (`home`) or `<project>/.notrecode/profiles/<name>.json` (`project`; none when the project does not load). */
  readonly read: (where: 'home' | 'project', name: string) => Effect.Effect<Option.Option<{ readonly document: UserProfileFile; readonly file: string }>, E, R>
  /** Names available, for the hint. */
  readonly available: Effect.Effect<ReadonlyArray<string>, E, R>
  /**
   * Default true. False for a load that cannot see the project's profiles (the runtime's installation-only pass): a name
   * it does not find is reported `missing` instead of failing, since the full load decides.
   */
  readonly strict?: boolean
  /**
   * The default profile the build ships (`packages/runtime/profiles/standard.json`), named in `layers`: it is the base of
   * every resolution, beneath the installation, the user profiles and the project, and nobody selects it.
   */
  readonly distributionFile: string
}) {
  const find = (name: string) =>
    Effect.gen(function* () {
      const home = yield* options.read('home', name)
      if (Option.isSome(home)) return Option.some<ProfileDocument>({ ...home.value, source: 'home' })
      const project = yield* options.read('project', name)

      if (Option.isSome(project)) return Option.some<ProfileDocument>({ ...project.value, source: 'project' })
      const builtin = builtinProfiles.find(profile => profile.name === name)
      return builtin === undefined ? Option.none<ProfileDocument>() : Option.some<ProfileDocument>({ document: builtin, source: 'builtin', file: null })
    })
  /**
   * The composition of one profile: every document that applies, base first, each with the parts its entry asked for.
   * `forbidden` names close an implicit same-name loop (the stacked project copy under its home profile).
   */
  const compositionOf = (top: ProfileDocument, forbidden: ReadonlySet<string>) =>
    Effect.gen(function* () {
      /**
       * One entry's document. A qualified key (`team/team-default`) is a snapshot embedded in the document that names
       * it, so it resolves against that map alone — never a path, a URL or a store lookup. An unqualified name reads
       * the home, the project, then the built-ins, as it always has.
       */
      const findEntry = (input: { readonly declaring: ProfileDocument; readonly name: string }) =>
        Effect.gen(function* () {
          if (!isQualifiedEntry(input.name)) return yield* find(input.name)

          const snapshot = input.declaring.document.imports?.[input.name]
          return snapshot === undefined
            ? Option.none<ProfileDocument>()
            : Option.some<ProfileDocument>({
                document: snapshotDocument(snapshot),
                source: input.declaring.source,
                file: input.declaring.file,
                key: input.name,
              })
        })
      /**
       * Depth-first, entries left to right, so a parent applies before the entry that asked for it (and later entries
       * win). A name already applied is not applied twice; the parts of its second mention would be a surprise, so a
       * repeat keeps the first. Returns the documents in application order.
       */
      const walk = (input: {
        readonly document: ProfileDocument
        readonly parts: ReadonlyArray<ProfilePart>
        readonly via: string
        readonly path: ReadonlyArray<string>
        readonly applied: ReadonlyArray<ProfileDocument>
      }): Effect.Effect<
        ReadonlyArray<{ readonly document: ProfileDocument; readonly parts: ReadonlyArray<ProfilePart>; readonly via: string }>,
        UserProfileFailure | E,
        R
      > =>
        Effect.gen(function* () {
          const self = input.document.document
          if (self.extends !== undefined && self.use !== undefined)
            return yield* new ProfileOverlayIncomplete({
              profile: options.name,
              entry: self.name,
              parts: [],
              message: `${self.name} sets both \`extends\` and \`use\``,
              hint: `Keep \`extends\` for one parent, or \`use\` for several: \`"use": ["${self.extends}"]\` reads the same.`,
            })
          const entries = self.use ?? (self.extends === undefined ? [] : [self.extends])
          const gathered: Array<{ readonly document: ProfileDocument; readonly parts: ReadonlyArray<ProfilePart>; readonly via: string }> = []
          // Sequential on purpose: `use` is ordered, and an entry's parents must apply before the entry itself.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const entry of entries) {
            const parsed = parseExtendsEntry(entry)
            const path = [...input.path, parsed.name]
            if (input.path.includes(parsed.name) || forbidden.has(parsed.name) || path.length > maxDepth)
              return yield* new ProfileCycle({
                profile: options.name,
                path,
                message: `${options.name} composes a cycle or a chain deeper than ${maxDepth}: ${[...input.path, parsed.name].join(' → ')}`,
                hint: `Remove the \`use\` entry that closes the loop in ${input.document.file ?? parsed.name}: ${parsed.name} is already being composed.`,
              })
            const parent = yield* findEntry({ declaring: input.document, name: parsed.name })
            if (Option.isNone(parent)) {
              const names = yield* options.available
              // A qualified key never falls back to a lookup: a snapshot this document does not embed is a pin that
              // has to be taken again, not a profile to create here.
              const qualified = isQualifiedEntry(parsed.name)
              return yield* new ProfileMissing({
                profile: options.name,
                missing: parsed.name,
                available: [...names],
                message: `${input.document.document.name} composes ${parsed.name}, which does not exist${qualified ? ' in it' : ''}`,
                hint: qualified
                  ? `${parsed.name} is a snapshot of another installation's profile, and ${input.document.file ?? input.document.document.name} embeds nothing under that key: take \`notre profiles export --resolved ${parsed.name.slice(parsed.name.indexOf('/') + 1)}\` there and re-create this profile with \`--imports ${parsed.name.slice(0, parsed.name.indexOf('/'))}=<that share>\`.`
                  : `Create it (\`notre profiles create ${parsed.name}\`), or use one of ${names.join(', ')} (\`notre profiles list\`).`,
              })
            }
            // A narrowed entry narrows what it composes too: taking `plugins` from a profile takes only `plugins`
            // from everything below it, so no further approval mode sneaks back in. A document below that sets none
            // of the narrowed parts contributes nothing (its own parents may still set one); only the document named
            // by the entry itself must set every part the entry asks for.
            const wanted: ReadonlyArray<ProfilePart> =
              input.parts.length === allParts.length && parsed.parts !== null
                ? parsed.parts.filter(isPart)
                : input.parts.filter(part => parsed.parts === null || parsed.parts.includes(part))
            const document = parent.value
            if (gathered.some(each => keyOf(each.document) === parsed.name) || input.applied.some(each => keyOf(each) === parsed.name)) continue
            const direct = input.path.length === 1
            const parts = direct
              ? yield* partsFor({ profile: options.name, entry, document: document.document })
              : wanted.filter(part => setsPart({ document: document.document, part }))
            const nested = yield* walk({ document, parts, via: entry, path, applied: [...input.applied, document] })
            gathered.push(...nested, ...(parts.length === 0 ? [] : [{ document, parts, via: entry }]))
          }

          return gathered
        })
      const contributions = yield* walk({ document: top, parts: allParts, via: top.document.name, path: [top.document.name], applied: [top] })

      return contributions
    })
  const home = yield* options.read('home', options.name)
  const project = yield* options.read('project', options.name)
  const top = Option.isSome(home)
    ? Option.some<ProfileDocument>({ ...home.value, source: 'home' })
    : Option.isSome(project)
      ? Option.some<ProfileDocument>({ ...project.value, source: 'project' })
      : Option.map(Option.fromNullishOr(builtinProfiles.find(profile => profile.name === options.name)), (document): ProfileDocument => ({
          document,
          source: 'builtin',
          file: null,
        }))
  if (Option.isNone(top)) {
    const names = yield* options.available
    if (options.selectedBy === 'invocation' && options.strict !== false)
      return yield* new UserProfileProblem({
        profile: options.name,
        message: `no profile is named ${options.name}`,
        hint: `Use one of ${names.join(', ')} (\`notre profiles list\`), or create it: \`notre profiles create ${options.name}\`.`,
      })
    const missing: ResolvedProfile = {
      active: { name: options.name, selectedBy: options.selectedBy, source: 'missing', file: null, chain: [], builtinIds: [] },
      config: {},
      document: { format: 'notrecode.profile', version: 1, name: options.name },
      // No profile was layered; the distribution's defaults still are, which is what a boot with a stale default runs.
      layers: [{ source: 'distribution', file: options.distributionFile }],
      accounts: [],
      contributions: [],
      builtinDocuments: [],
    }
    return missing
  }
  const topDocs = yield* compositionOf(top.value, new Set())
  const base: Option.Option<ProfileDocument> =
    Option.isSome(home) && Option.isSome(project) ? Option.some<ProfileDocument>({ ...project.value, source: 'project' }) : Option.none()
  // The committed copy is the base the personal one composes from, so its settings apply first and stay where home is silent.
  // Each document applies once, deepest first: the base's composition, the base, the composition, then the profile itself.
  const baseDocs = Option.isNone(base) ? [] : yield* compositionOf(base.value, new Set([options.name]))

  const applied: ReadonlyArray<{ readonly document: ProfileDocument; readonly parts: ReadonlyArray<ProfilePart>; readonly via: string }> = [
    ...baseDocs,
    ...Option.toArray(Option.map(base, each => ({ document: each, parts: allParts, via: each.document.name }))),
    ...topDocs,
    { document: top.value, parts: allParts, via: top.value.document.name },
  ].filter(
    (each, index, all) =>
      all.findIndex(
        other => other.document.source === each.document.source && other.document.file === each.document.file && keyOf(other.document) === keyOf(each.document),
      ) === index,
  )
  const config = applied.reduce<ProfileConfig>((acc, each) => layer(acc, contribute({ document: each.document.document, parts: each.parts })), {})
  const contributions: ReadonlyArray<ProfileContribution> = applied.map((each, index) => ({
    // A snapshot answers to the key that pins it (`team/team-default`), which is what `via` and the reader show.
    profile: keyOf(each.document),
    source: each.document.source,
    file: each.document.file,
    parts: each.parts,
    via: each.via,
    order: index + 1,
  }))
  // Nearest first, as every profile reader has always printed it: the last entry of a `use` list wins, so it is nearest.
  const chain = contributions
    .map(each => each.profile)
    .filter(name => name !== options.name)
    .toReversed()
    .filter((name, index, all) => all.indexOf(name) === index)
  const resolved: ResolvedProfile = {
    active: {
      name: options.name,
      selectedBy: options.selectedBy,
      source: top.value.source,
      file: top.value.file,
      chain,
      builtinIds: Object.keys(config.plugins?.builtin ?? {}),
    },
    config,
    document: top.value.document,
    layers: [
      { source: 'distribution' as const, file: options.distributionFile },
      ...applied.map(each => ({ source: each.document.source, file: each.document.file })),
    ].filter((layer, index, all) => all.findIndex(other => other.source === layer.source && other.file === layer.file) === index),
    contributions,
    builtinDocuments: applied.flatMap(each => {
      const ids = Object.keys(each.document.document.config?.plugins?.builtin ?? {})
      return ids.length === 0 ? [] : [{ profile: keyOf(each.document), file: each.document.file, ids }]
    }),
    accounts: declaredIn(applied.map(each => ({ document: each.document.document, parts: each.parts }))),
  }
  return resolved
})

/** Declared accounts over the applied documents: a later one (the person's home profile) replaces a name it sets again. */
const declaredIn = (
  documents: ReadonlyArray<{ readonly document: UserProfileFile; readonly parts: ReadonlyArray<ProfilePart> }>,
): ReadonlyArray<ProfileAccount> => {
  const byName = new Map<string, ProfileAccount>()
  for (const each of documents) for (const account of accountsOf(each)) byName.set(account.name, account)
  return [...byName.values()]
}

const rank = (mode: ApprovalMode) => (ApprovalModes.isFullAccess(mode) ? approvalModes.indexOf('full-auto') : approvalModes.indexOf(mode))

/**
 * The built-in team profile's config without the switches the installation file already decided (multiplayer D115):
 * `notre sharing start --team` selects it to turn the team set on in one key, not to undo a person's own
 * `enabled: false` (presence a person found noisy stays off). Any other profile keeps winning over the installation, as
 * a profile a person wrote or picked by name is itself their decision.
 */
const teamUndecided = (profile: ResolvedProfile | null, installation: InstallationConfigFile): ProfileConfig => {
  if (profile === null) return {}
  const builtin = profile.config.plugins?.builtin
  if (profile.active.name !== 'team' || profile.active.source !== 'builtin' || builtin === undefined) return profile.config
  const decided = installation.plugins?.builtin ?? {}
  const kept = Record.filter(builtin, (settings, id) => !(settings.enabled === true && decided[id]?.enabled === false))
  return { ...profile.config, plugins: { ...profile.config.plugins, builtin: kept } }
}

/**
 * The installation document with the distribution's default profile and the selected profile laid over it, so
 * `mergeConfig` then applies the project as usual: distribution defaults, installation, user profile, project. The
 * approval mode a person chose a profile for (flag, environment, installation) replaces the installation's; one a
 * repository suggested may only tighten it, like any project setting.
 */
const overlay = (options: {
  readonly installation: InstallationConfigFile
  /** The default profile this build ships: beneath the installation, and beneath whatever profile is selected. */
  readonly distribution: DistributionProfile
  readonly profile: ResolvedProfile | null
}): InstallationConfigFile => {
  const installation = options.installation
  const distribution = options.distribution.document.config ?? {}
  // A distribution names its built-in set as the keys of `plugins.builtin`, the only ordered list the profile format
  // spells; an entry that sets no field therefore means "shipped, default unchanged". Those keys are the registry's
  // catalog and boot order (`builtins.ts`), not an installation setting: layering them would hand every boot 67 config
  // ids to validate, including ones the entry point at hand ships no code for.
  // `source` and `version` say where an install fetches the entry (tooling/composition/README.md, the CLI core split S2); a boot reads neither, so
  // an entry that sets only them is as unswitched as an empty one. Its `enabled` is the entry's default (`builtins.ts`
  // `fromDistribution`), not a switch: layered here it would read as a person's explicit off.
  const listed = distribution.plugins?.builtin ?? {}
  const switched = Record.filterMap(listed, settings => (settings.config === undefined ? Result.failVoid : Result.succeed({ config: settings.config })))
  const defaults = distribution.plugins === undefined ? distribution : { ...distribution, plugins: { ...distribution.plugins, builtin: switched } }
  const merged = layer(layer(defaults, { plugins: installation.plugins ?? {} }), teamUndecided(options.profile, installation))
  const installationMode = installation.approvals?.mode ?? defaults.approvals?.mode
  const profileMode = options.profile?.config.approvals?.mode
  const suggested = options.profile?.active.selectedBy === 'project'
  const mode = profileMode === undefined || (suggested && rank(profileMode) >= rank(installationMode ?? 'ask')) ? installationMode : profileMode
  const plugins = merged.plugins === undefined ? installation.plugins : { ...installation.plugins, ...merged.plugins }
  return {
    ...installation,
    ...(plugins === undefined ? {} : { plugins }),
    ...(mode === undefined ? {} : { approvals: { ...installation.approvals, mode } }),
  }
}

/** Selection, composition (`use`/`extends`), and the overlay on the installation document; plus the built-in profiles. */
export class UserProfiles {
  static readonly builtin = builtinProfiles
  static readonly reserved: ReadonlyArray<string> = builtinProfiles.map(profile => profile.name)
  static readonly select = select
  static readonly resolve = resolve
  static readonly overlay = overlay
  static readonly layer = layer
  static readonly parseExtendsEntry = parseExtendsEntry
  static readonly describeComposition = describeComposition
  /** One document's contribution, narrowed to parts: what a `use` entry takes from it. */
  static readonly contribute = contribute
  /** The parts one `use` entry takes, validated: the same rules boot applies, for `profiles.import` previews. */
  static readonly partsFor = partsFor
  /** The first reason this document may not be committed in a project (accounts, secret, model, machine path). */
  static readonly sharedProblem = sharedProfileProblem
}
