import { defineOperation } from '@notrecode/kernel/operation'
import { ActiveProfile, ProfileConfig, ProfileName, ProfileOverlayIncomplete, ProfileParts, UserProfileFile } from '@notrecode/runtime'
import { Schema } from 'effect'
import { Applied, ConfigConfirmationRequired, ConfigImportInvalid, ConfigScopeRefused, ConfigStoreFailure, ConfigValueInvalid } from './contracts.ts'
import { ProfileDiff, ProfileDiffRow } from './profile-diff.ts'

/**
 * Named user profiles as operations (`profiles.*`): one person's settings and plugin switches, layered between the
 * installation and the project. Every channel (agents, MCP, `notre profiles …`, the web palette) calls these.
 */

export const ProfileSource = Schema.Literals(['builtin', 'home', 'project', 'distribution'])
export type ProfileSource = typeof ProfileSource.Type

/** One profile document that applied, in order, and what it contributed: what a composition adds over a single `extends`. */
const ProfileContribution = Schema.Struct({
  profile: Schema.String,
  source: ProfileSource,
  file: Schema.NullOr(Schema.String),
  parts: Schema.Array(ProfileParts),
  /** The `use` entry that asked for it; the profile's own name for its own document. */
  via: Schema.String,
  order: Schema.Int,
})
type ProfileContribution = typeof ProfileContribution.Type

/** Where a new or imported profile is stored: the project (committed, shared with collaborators) or the home (personal). */
export const ProfilePlace = Schema.Literals(['project', 'home'])
export type ProfilePlace = typeof ProfilePlace.Type

export class ProfileUnknown extends Schema.TaggedError<ProfileUnknown>()('ProfileUnknown', {
  name: Schema.String,
  available: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ProfileRefused extends Schema.TaggedError<ProfileRefused>()('ProfileRefused', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const Errors = Schema.Union([ProfileUnknown, ProfileRefused, ConfigValueInvalid, ConfigStoreFailure, ConfigScopeRefused])

export const ProfileRow = Schema.Struct({
  /** The name; `id` too, so a setup prompt can offer the rows as choices. */
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  source: ProfileSource,
  file: Schema.NullOr(Schema.String),
  extends: Schema.NullOr(Schema.String),
  /** The composition in one line (`full + web[plugins]`); `null` for a profile that starts from nothing. */
  composition: Schema.NullOr(Schema.String),
  /** The built-ins it switches on, after `extends`. */
  enables: Schema.Array(Schema.String),
  disables: Schema.Array(Schema.String),
  approvals: Schema.NullOr(Schema.String),
  /** The one this process would use now. */
  active: Schema.Boolean,
  /** This row is the project base a same-named home profile layers over: its settings still apply, under the home ones. */
  shadowed: Schema.Boolean,
})
export type ProfileRow = typeof ProfileRow.Type

export const ProfileList = Schema.Struct({
  /** The profile in effect here, and how it was chosen; `null` means the defaults (`minimal`). */
  active: Schema.NullOr(ActiveProfile),
  /**
   * The default profile the build ships (the distribution's): the layer beneath the installation, every user profile and
   * the project. It is not a profile anyone selects, so it is not one of `profiles`.
   */
  base: Schema.Struct({ name: Schema.String, file: Schema.String, description: Schema.String }),
  /** Whether a person picked one for this installation or project (`profile.default`, `profile.projects`). */
  chosen: Schema.Boolean,
  profiles: Schema.Array(ProfileRow),
})
export type ProfileList = typeof ProfileList.Type

export const profilesList = defineOperation({
  id: 'profiles.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Profiles: the built-in ones (minimal, full, team), those in the home and those committed in the project, each with the built-ins it turns on, and which one applies here and why (--profile, NOTRECODE_PROFILE, the installation default, the project suggestion).',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  output: ProfileList,
  error: Errors,
})

export const ProfileDetail = Schema.Struct({
  name: Schema.String,
  source: ProfileSource,
  file: Schema.NullOr(Schema.String),
  /** Every document whose settings apply, base first: a same-named home profile sits over the project's copy. */
  layers: Schema.Array(Schema.Struct({ source: ProfileSource, file: Schema.NullOr(Schema.String) })),
  /** The profiles it is composed from, in application order (`extends` reads as its one entry). */
  chain: Schema.Array(Schema.String),
  /** Every document that contributed, in order, with the parts each one gave. */
  contributions: Schema.Array(ProfileContribution),
  document: UserProfileFile,
  /** Its settings with the composition applied: what the boot lays over the installation. */
  effective: ProfileConfig,
  /** Every setting it changes against the defaults. */
  diff: Schema.Array(ProfileDiffRow),
})
export type ProfileDetail = typeof ProfileDetail.Type

const NameInput = { name: ProfileName, project: Schema.optionalKey(Schema.NullOr(Schema.String)) }

export const profilesGet = defineOperation({
  id: 'profiles.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One profile: its document, where it is stored, what it is composed from (`extends`/`use`), what each composed document contributed, its effective settings and every setting it changes against the defaults.',
  input: Schema.Struct(NameInput),
  output: ProfileDetail,
  error: Errors,
})

export const profilesDiff = defineOperation({
  id: 'profiles.diff',
  kind: 'query',
  description: 'What a profile changes against the defaults, or against another profile (`against`), setting by setting.',
  input: Schema.Struct({ ...NameInput, against: Schema.optionalKey(ProfileName) }),
  output: ProfileDiff,
  error: Errors,
})

export const ProfileWritten = Schema.Struct({
  name: Schema.String,
  place: ProfilePlace,
  file: Schema.String,
  document: UserProfileFile,
  /** It replaced an existing document. */
  replaced: Schema.Boolean,
  diff: Schema.Array(ProfileDiffRow),
  hint: Schema.String,
})
export type ProfileWritten = typeof ProfileWritten.Type

export const profilesCreate = defineOperation({
  id: 'profiles.create',
  kind: 'mutation',
  asksAs: 'creates a profile',
  ownerOnly: true,
  description:
    'Create a profile in the project (`.notrecode/profiles/<name>.json`, the shared base committed for every collaborator; accounts stay in a same-named home profile) or the home: empty, from the current installation and project settings (`fromCurrent`), from another profile (`extends`), or composed from several (`use`: `"full"`, `"web"`, or `"strict[plugins]"` for parts of one), with built-ins to enable or disable and packs whose plugins it turns on. `imports` embeds a profile of another installation by value — `"<origin>=<share>"`, the share `profiles.export` prints with `resolved` — and a `use` entry `"<origin>/<name>"` composes that pinned snapshot, so the boot needs no other installation and no network. Refuses an existing name unless `overwrite`. Runs only when the person asked.',
  input: Schema.Struct({
    name: ProfileName,
    description: Schema.optionalKey(Schema.String),
    /** Default `project` inside a project, else `home`. */
    place: Schema.optionalKey(ProfilePlace),
    extends: Schema.optionalKey(ProfileName),
    use: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * Snapshots of another installation's profiles to embed, one `"<origin>=<share>"` each: `origin` is your own alias
     * for where it came from, `share` the string `profiles.export` prints with `resolved`. A `use` entry
     * `"<origin>/<name>"` then composes that pinned copy; nothing is fetched, now or at boot.
     */
    imports: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** Start from the plugin switches and approval mode the installation and project files set now. */
    fromCurrent: Schema.optionalKey(Schema.Boolean),
    enable: Schema.optionalKey(Schema.Array(Schema.String)),
    disable: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Plugin-manager packs (`packs.list`) whose built-in plugins and presets it turns on. */
    packs: Schema.optionalKey(Schema.Array(Schema.String)),
    approvals: Schema.optionalKey(Schema.Literals(['ask', 'auto-edit', 'auto-review', 'full-access'])),
    layout: Schema.optionalKey(Schema.NonEmptyString),
    theme: Schema.optionalKey(Schema.NonEmptyString),
    overwrite: Schema.optionalKey(Schema.Boolean),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  output: ProfileWritten,
  error: Schema.Union([
    ProfileUnknown,
    ProfileRefused,
    ProfileOverlayIncomplete,
    ConfigImportInvalid,
    ConfigValueInvalid,
    ConfigStoreFailure,
    ConfigScopeRefused,
  ]),
})

export const profilesUse = defineOperation({
  id: 'profiles.use',
  kind: 'mutation',
  personOnly: {
    step: 'run `notre profiles use <name>`',
    undo: '`notre profiles use <previous profile>`',
  },
  exposure: ['admin'],
  description:
    'Make a profile the default for this installation (`profile.default`), or for this project only (`thisProject`, stored in the installation file, never in the repository); `clear` returns to the defaults. `minimal` is the solo set: as the installation default on a home that shares, it first goes back to solo (`sharing.stop`), refused while something is still shared. A profile that changes the permission request mode is switched only by a person. Applies live. Runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.optionalKey(ProfileName),
    thisProject: Schema.optionalKey(Schema.Boolean),
    clear: Schema.optionalKey(Schema.Boolean),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  output: Schema.Struct({
    name: Schema.NullOr(Schema.String),
    previous: Schema.NullOr(Schema.String),
    key: Schema.String,
    /** The profile in effect afterwards (`--profile` or NOTRECODE_PROFILE in this process still win). */
    active: Schema.NullOr(ActiveProfile),
    live: Schema.NullOr(Applied),
    hint: Schema.String,
  }),
  error: Schema.Union([ProfileUnknown, ProfileRefused, ConfigValueInvalid, ConfigStoreFailure, ConfigScopeRefused]),
})

export const profilesUpdate = defineOperation({
  id: 'profiles.update',
  kind: 'mutation',
  asksAs: 'changes a profile',
  description:
    'Edit a stored profile where it lives (home or project): only the fields given change. `description`; `use` (its composition; `[]` drops it); `enable`/`disable` plugin switches, `inherit` takes a switch back out; `approvals` (`null` drops it); `rename` moves it and every installation choice that named it, so the active profile stays active. Built-in profiles cannot be edited: create one that uses them. Runs only when the person asked.',
  input: Schema.Struct({
    name: ProfileName.annotate({ description: 'The profile to edit, as `notre profiles list` prints it.' }),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
      description: "The project root whose profiles to read; default the current project, `null` the home's only.",
    }),
    rename: Schema.optionalKey(ProfileName).annotate({
      description: 'A new name; the document moves and `profile.default` / `profile.projects` follow it.',
    }),
    description: Schema.optionalKey(Schema.String).annotate({ description: "The profile's description; `''` removes it." }),
    /** The profiles it is composed from, in order; `[]` drops the composition (and an `extends`). */
    use: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /** Built-in plugins it switches on. */
    enable: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Built-in plugins it switches off. */
    disable: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Built-in plugins whose switch it drops, so the composition or the installation decides again. */
    inherit: Schema.optionalKey(Schema.Array(Schema.String)),
    approvals: Schema.optionalKey(Schema.NullOr(Schema.Literals(['ask', 'auto-edit', 'auto-review', 'full-access']))).annotate({
      description: 'The permission request mode it sets: ask, auto-edit, auto-review or full-access; `null` drops it.',
    }),
    place: Schema.optionalKey(ProfilePlace).annotate({
      description: 'Which copy to edit when the home and the project both have one: home or project (default: home).',
    }),
  }),
  output: ProfileWritten,
  error: Schema.Union([
    ProfileUnknown,
    ProfileRefused,
    ProfileOverlayIncomplete,
    ConfigImportInvalid,
    ConfigValueInvalid,
    ConfigStoreFailure,
    ConfigScopeRefused,
  ]),
})

export const ProfileExport = Schema.Struct({
  document: UserProfileFile,
  /** `notreprofile1.` + base64url(gzip(JSON)): pasteable into `notre profiles import`. */
  share: Schema.String,
  /** Account and secret names it references; values never leave the machine. */
  references: Schema.Array(Schema.String),
  /** Values that looked like a credential and left as a `secret:` placeholder instead (`config.export`'s scrub). */
  redacted: Schema.Array(Schema.String),
})
export type ProfileExport = typeof ProfileExport.Type

export const profilesExport = defineOperation({
  id: 'profiles.export',
  kind: 'query',
  description:
    'A profile as a shareable document and a short share string. It holds only settings, plugin switches and references (account names, secret:ALIAS); credentials are never part of a profile.',
  input: Schema.Struct({ ...NameInput, resolved: Schema.optionalKey(Schema.Boolean) }),
  output: ProfileExport,
  error: Errors,
})

export const profilesImport = defineOperation({
  id: 'profiles.import',
  kind: 'mutation',
  asksAs: { does: 'imports a profile', onlyWith: ['apply'] },
  description:
    'Preview, then save, a profile from a document or share string. Without apply nothing is written: it shows what the profile changes against the defaults, built-ins this installation does not have, and whether it replaces one. `apply: true` needs `confirm: true` and runs only when the person asked.',
  input: Schema.Struct({
    document: Schema.optionalKey(Schema.Json),
    share: Schema.optionalKey(Schema.String),
    /** Store it under another name. */
    name: Schema.optionalKey(ProfileName),
    place: Schema.optionalKey(ProfilePlace),
    apply: Schema.optionalKey(Schema.Boolean),
    confirm: Schema.optionalKey(Schema.Boolean),
    project: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    name: Schema.String,
    place: ProfilePlace,
    file: Schema.String,
    replaces: Schema.Boolean,
    diff: Schema.Array(ProfileDiffRow),
    /** Built-in ids it names that this installation does not ship: skipped at boot. */
    unknownBuiltins: Schema.Array(Schema.String),
    hint: Schema.String,
  }),
  error: Schema.Union([
    ProfileRefused,
    ProfileUnknown,
    ProfileOverlayIncomplete,
    ConfigImportInvalid,
    ConfigConfirmationRequired,
    ConfigValueInvalid,
    ConfigStoreFailure,
    ConfigScopeRefused,
  ]),
})

export const profilesRemove = defineOperation({
  id: 'profiles.remove',
  kind: 'mutation',
  personOnly: {
    optIn: 'confirm',
    step: 'run `notre profiles remove <name>`',
    undo: 'import the profile again from its export: `notre profiles import <file>`',
  },
  description:
    "Delete a stored profile (built-ins cannot be removed). The installation's own choice of it (`profile.default`, `profile.projects`) is cleared too. Destructive: requires confirm: true. Runs only when the person asked.",
  input: Schema.Struct({ ...NameInput, place: Schema.optionalKey(ProfilePlace), confirm: Schema.Literal(true) }),
  output: Schema.Struct({ name: Schema.String, file: Schema.String, cleared: Schema.Array(Schema.String), hint: Schema.String }),
  error: Errors,
})

export const profileOperations = [
  profilesList,
  profilesGet,
  profilesDiff,
  profilesCreate,
  profilesUse,
  profilesUpdate,
  profilesExport,
  profilesImport,
  profilesRemove,
]
