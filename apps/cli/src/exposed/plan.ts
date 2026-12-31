import { commandAliases } from '../command-aliases.ts'
import { type CommandEntry, commandGroups, commandTable } from '../command-table.ts'
import type { ExposedOperation } from './manifest.ts'
import { jsonShape, summaryOf } from './description.ts'
import {
  aliasWordPath,
  declaredAliasLetters,
  isAliasLetter,
  resolveAliasClaims,
  type AliasClash,
  type AliasClaim,
} from '@notrecode/runtime-contracts/cli-aliases'
import type { CliVerdict } from '@notrecode/runtime-contracts/exposure-presentation'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { type FieldSpec, fieldsOf } from '@notrecode/runtime-contracts/schema-fields'

/** One positional argument of a generated command. */
interface PositionalSpec {
  readonly field: FieldSpec
  /** Read when the argument is omitted (`NOTRE_THREAD_ID`). */
  readonly env: string | undefined
  /** An array field: every remaining argument (`<file…>`). */
  readonly variadic: boolean
}

/** One `notre <group> <verb>` generated from an exposed operation. */
export interface GeneratedCommand {
  /** `reviews.requestChanges` → `['reviews', 'request-changes']`, or the exposure's `cli.path`. */
  readonly path: ReadonlyArray<string>
  /** Other paths that run the same command, unlisted in help and completion (`cli.aliases` entries that are paths). */
  readonly aliases: ReadonlyArray<ReadonlyArray<string>>
  readonly exposed: ExposedOperation
  /** Flags, in schema order; the confirm opt-in is not among them (`--yes` sets it). */
  readonly fields: ReadonlyArray<FieldSpec>
  /** Flag name → the other spellings it accepts (`cli.flags`). */
  readonly flagAliases: Readonly<Record<string, ReadonlyArray<string>>>
  /** The arguments, in order (`cli.positional`, else the id the command acts on: `notre reviews get <reviewId>`). */
  readonly positionals: ReadonlyArray<PositionalSpec>
  /** The first argument, which completion offers candidates for. */
  readonly positional: FieldSpec | undefined
  /** The input key `--yes` sets to `true`, when the operation has the destructive opt-in. */
  readonly confirmKey: string | undefined
  /** The opt-in is optional: without `--yes` the command first calls without it and shows the preview it answers. */
  readonly previewFirst: boolean
  /** Destructive (marked so, or it takes the opt-in): a terminal asks first, anything else needs `--yes`. */
  readonly destructive: boolean
  /** Flag name → the exposed list operation whose results complete it (`review-id` → `reviews.list`). */
  readonly idLists: Readonly<Record<string, string>>
  /** Flag name → the dotted path to the rows in its list's output, when the exposure names one (`columns`). */
  readonly idRows: Readonly<Record<string, string>>
  /** The output field that decides the exit code, and the values that mean it did not pass (`cli.verdict`). */
  readonly verdict: CliVerdict | undefined
  /**
   * The one-letter alias of this command's own word (`threads list` → `l`): its word's first letter, kept only where that
   * letter is unique among its siblings at that level. Derived from the operation's group, never declared per operation,
   * and absent when the letter is taken (`plan.ts` reports why in `dropped`).
   */
  readonly alias: string | undefined
  /**
   * The word path a configured letter naming this operation answers at: the group's own word for a group default
   * (`inbox`), else the command's own path (`notifications list`), so `cli.aliases` maps a letter to an operation.
   */
  readonly aliasTarget: ReadonlyArray<string>
  /**
   * The one-letter aliases this exposure claims (`cli.aliases` strings) that the table kept, each on the word it
   * abbreviates: the group's own word for `cli.default`, else the command's own path. A claim two plugins share is
   * dropped by neither winning (`exposedPlan.clashes`) and reported with the `cli.aliases` key that settles it.
   */
  readonly declared: ReadonlyArray<{ readonly letter: string; readonly at: ReadonlyArray<string> }>
  /**
   * The action its group runs when called bare (`cli.default`): `notre inbox` is `notre inbox list` with its flags, and the
   * group's help still lists the verbs below the word. False everywhere else, where a bare group prints its help.
   */
  readonly default: boolean
}

/** Global and generated flags a field must not shadow; a field that would is spelled `--<name>-value`. */
const reserved = new Set(['json', 'quiet', 'q', 'no-color', 'help', 'h', 'version', 'input', 'yes', 'brief', 'remote', 'remote-url', 'server'])

/** An input field that names the one thing a command acts on, also readable as a positional (`notre accounts quota <account>`). */
const idField = /^(?:id|thread|account|[a-z][A-Za-z]*Id)$/u

/**
 * `id` in `<group>.<verb>` lists from `<group>.list`; `thread`/`threadId` from `threads.list`; `<x>Id` from `<x>s.list`.
 * Only exposed list operations count, so completing never calls something the channel does not offer.
 */
const listFor = (options: { readonly group: string; readonly field: string; readonly exposed: ReadonlySet<string> }) => {
  const candidate =
    options.field === 'id'
      ? `${options.group}.list`
      : options.field === 'thread' || options.field === 'threadId'
        ? 'threads.list'
        : `${options.field.slice(0, -2)}s.list`
  return options.exposed.has(candidate) ? candidate : undefined
}

const pathOf = (operationId: string) => operationId.split('.').map(kebab)

/** What the hand-written commands stand in for: their paths, and the operations they name in `replaces`. */
interface HandWritten {
  readonly paths: ReadonlySet<string>
  readonly replaces: ReadonlySet<string>
}

/** Top-level words a third-party plugin's command may never take, besides every built-in group (`help`, `version`…). */
const reservedRoots = ['chat', 'serve', 'setup', 'lkg', 'tui', 'repl', 'tool', 'ops', 'op', 'guide', 'completions', 'help', 'version', 'status', 'wake', 'pair']

const handWritten = (table: ReadonlyArray<CommandEntry> = commandTable): HandWritten => ({
  paths: new Set(table.map(entry => entry.path)),
  replaces: new Set(table.flatMap(entry => entry.replaces ?? [])),
})

/** An exposed operation that gets no command (or an alias that gets no path), why, and how to run it anyway. */
interface DroppedCommand {
  readonly operation: string
  /** The path it asked for (`cli.path`, an alias, or the id's). */
  readonly path: string
  readonly alias: boolean
  /** The plugin that serves it, when the manifest knows (`plugins.list`). */
  readonly plugin: string | null
  readonly reason: string
  /** What still runs it: `notre tool <id>`, or the command's own path when only an alias was dropped. */
  readonly fallback: string
}

/** A third-party operation: served by an installed or hot plugin. Without an origin (no plugin manager) it is built in. */
const thirdParty = (operation: ExposedOperation) => operation.origin !== undefined && operation.origin.kind !== 'builtin'

/** The plugin whose alias claims rank below every built-in command; `null` for a built-in operation. */
const pluginOf = (operation: ExposedOperation): string | null => (thirdParty(operation) ? (operation.origin?.plugin ?? null) : null)

/** The `cli.aliases` entries that are alternative paths (arrays); a string is a claimed letter instead. */
const pathAliasesOf = (operation: ExposedOperation): ReadonlyArray<ReadonlyArray<string>> =>
  (operation.cli?.aliases ?? []).flatMap(entry => (typeof entry === 'string' ? [] : [entry]))

/** `cli.flags` renames a field's flag (keyed by the dotted input field) and gives it aliases. */
const namedFields = (operation: ExposedOperation, fields: ReadonlyArray<FieldSpec>) => {
  const names = operation.cli?.flags ?? {}
  const renamed = fields.map(field => {
    const name = names[field.key.join('.')]
    if (name === undefined) return { field: reserved.has(field.flag) ? { ...field, flag: `${field.flag}-value` } : field, aliases: [] }
    return typeof name === 'string' ? { field: { ...field, flag: name }, aliases: [] } : { field: { ...field, flag: name.name }, aliases: name.aliases }
  })
  return {
    fields: renamed.map(each => each.field),
    flagAliases: Object.fromEntries(renamed.filter(each => each.aliases.length > 0).map(each => [each.field.flag, each.aliases] as const)),
  }
}

/** `cli.positional` in order; without it, the required id-like string the command acts on (`notre notes get <id>`). */
const positionalsOf = (operation: ExposedOperation, fields: ReadonlyArray<FieldSpec>): ReadonlyArray<PositionalSpec> => {
  const declared = operation.cli?.positional
  if (declared === undefined) {
    const id = fields.find(field => field.key.length === 1 && field.type === 'string' && !field.repeated && field.required && idField.test(field.key[0] ?? ''))
    return id === undefined ? [] : [{ field: id, env: undefined, variadic: false }]
  }
  return declared.flatMap(entry => {
    const name = typeof entry === 'string' ? entry : entry.field
    // A nested field is named by its dotted path (`to.agent` for `notre threads handoff <thread> <agent>`).
    const field = fields.find(each => each.key.join('.') === name && each.type !== 'json' && each.type !== 'boolean')
    return field === undefined ? [] : [{ field, env: typeof entry === 'string' ? undefined : entry.env, variadic: field.repeated }]
  })
}

/** Builds one operation's command at `path`; the clash policy (`planAll`) decides which ones are kept. */
const commandOf = (options: {
  readonly operation: ExposedOperation
  readonly path: ReadonlyArray<string>
  readonly aliases: ReadonlyArray<ReadonlyArray<string>>
  readonly exposed: ReadonlySet<string>
  readonly alias: string | undefined
  readonly declared: ReadonlyArray<{ readonly letter: string; readonly at: ReadonlyArray<string> }>
}): GeneratedCommand => {
  const operation = options.operation
  const all = fieldsOf(operation.inputSchema)
  const confirm = all.find(field => field.confirm)
  const named = namedFields(
    operation,
    all.filter(field => !field.confirm),
  )
  const fields = named.fields
  const group = operation.operation.split('.')[0] ?? ''
  // A completion the exposure declares wins over the naming convention (`status` of backlog.move → backlog.list columns).
  const declared = (name: string | undefined) => (name === undefined ? undefined : operation.complete?.[name])
  const idLists = Object.fromEntries(
    fields.flatMap(field => {
      const [name] = field.key
      const listed = field.key.length === 1 ? declared(name)?.list : undefined
      const list =
        listed ??
        (field.key.length === 1 && field.type === 'string' && name !== undefined && idField.test(name)
          ? listFor({ group, field: name, exposed: options.exposed })
          : undefined)
      return list === undefined ? [] : [[field.flag, list] as const]
    }),
  )
  const idRows = Object.fromEntries(
    fields.flatMap(field => {
      const rows = field.key.length === 1 ? declared(field.key[0])?.rows : undefined
      return rows === undefined ? [] : [[field.flag, rows] as const]
    }),
  )
  const positionals = positionalsOf(operation, fields)
  return {
    path: options.path,
    aliases: options.aliases,
    exposed: operation,
    fields,
    flagAliases: named.flagAliases,
    positionals,
    positional: positionals[0]?.field,
    confirmKey: confirm?.key[0],
    previewFirst: confirm !== undefined && !confirm.required,
    destructive: operation.destructive || confirm !== undefined,
    idLists,
    idRows,
    verdict: operation.cli?.verdict,
    alias: options.alias,
    declared: options.declared,
    aliasTarget: aliasWordPath({ path: options.path, default: operation.cli?.default === true }),
    default: operation.cli?.default === true,
  }
}

/**
 * The generated command table and what it leaves out, decided in this one place so `--help`, completion, the REPL,
 * `notre ops exposed` and `notre plugins info` agree (they all read the cached manifest through it):
 *
 * 1. a hand-written command at the same path, or one that lists the operation in `replaces`, overrides it (not a drop);
 * 2. a primary path beats an alias: an alias another command's path (or a hand-written one) holds is dropped, and two
 *    aliases on one path are both dropped;
 * 3. two primaries on one path: neither gets it; both stay reachable with `notre tool <id>`;
 * 4. a third-party plugin (installed or hot) generates commands only under its own group, the first segment of its
 *    operation id, and never under a built-in group or a reserved word (`reservedRoots`).
 *
 * Every rule runs over all operations (a clash elsewhere can drop an alias here), even when only one group is built.
 */
/**
 * Why a generated verb keeps no one-letter alias, or `undefined` when it keeps its own first letter. The whole rule, in
 * one place: a verb's alias is its word's first letter, and it keeps that letter only where it is unique among its
 * siblings at that level and no declared alias there already spells it — `threads list` is `l`. A verb that cannot have
 * one keeps none: it is never handed another sibling's letter, and `withheld` says why it has no shorthand.
 */
const aliasReason = (options: {
  readonly letter: string
  readonly prefix: ReadonlyArray<string>
  readonly siblings: ReadonlySet<string>
  readonly rivals: ReadonlyArray<string>
  readonly claimed: ReadonlyArray<string>
}): string | undefined => {
  const there = `under notre ${options.prefix.join(' ')}`
  if (options.letter === '') return 'its word has no letter'
  if (options.rivals.length > 0) return `its first letter "${options.letter}" is also the first letter of ${options.rivals.join(', ')}`
  if (options.siblings.has(options.letter)) return `"${options.letter}" is a command of its own ${there}`
  if (options.claimed.includes(options.letter)) return `"${options.letter}" is declared as the alias of another command ${there}`
  return undefined
}

/** The letters the exposures claim that the table keeps, and the clashes nobody settled (`cli-aliases.ts`). */
interface ResolvedClaims {
  readonly kept: ReadonlyArray<AliasClaim & { readonly path: ReadonlyArray<string> }>
  readonly clashes: ReadonlyArray<AliasClash>
}

const placeCommands = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) => {
  const written = options.handWritten ?? handWritten()
  const dropped: Array<DroppedCommand> = []
  /** Verbs that take no shorthand, and why: a letter two siblings share is never reassigned (`command-aliases.ts`). */
  const withheld: Array<{ readonly path: string; readonly alias: string; readonly reason: string }> = []
  const drop = (operation: Pick<ExposedOperation, 'operation' | 'origin'>, path: ReadonlyArray<string>, reason: string, fallback?: string) =>
    dropped.push({
      operation: operation.operation,
      path: path.join(' '),
      alias: fallback !== undefined,
      plugin: operation.origin?.plugin ?? null,
      reason,
      fallback: fallback ?? `notre tool ${operation.operation}`,
    })

  const candidates = options.operations.flatMap(operation => {
    const path = operation.cli?.path ?? pathOf(operation.operation)
    if (written.paths.has(path.join(' ')) || written.replaces.has(operation.operation)) return []
    if (operation.cli?.path === undefined && path.length < 2) {
      drop(operation, path, 'a one-word operation id has no group to live under')
      return []
    }
    return [{ operation, path }]
  })

  const builtInRoots = new Set([
    ...reservedRoots,
    ...[...written.paths].map(path => path.split(' ')[0] ?? ''),
    ...Object.keys(commandGroups).map(path => path.split(' ')[0] ?? ''),
    ...candidates.filter(each => !thirdParty(each.operation)).map(each => each.path[0] ?? ''),
  ])
  /** Why a third-party plugin may not use `path`, or undefined when it may (rule 4). */
  const outsideOwnGroup = (operation: ExposedOperation, path: ReadonlyArray<string>) => {
    if (!thirdParty(operation)) return undefined
    const own = kebab(operation.operation.split('.')[0] ?? '')
    if (builtInRoots.has(own)) return `\`${own}\` is a built-in command name; a plugin's commands live under a group of its own`
    if (path[0] !== own) return `a plugin's commands stay under its own group \`notre ${own}\``
    return undefined
  }
  const allowed = candidates.filter(each => {
    const refused = outsideOwnGroup(each.operation, each.path)
    if (refused !== undefined) drop(each.operation, each.path, refused)
    return refused === undefined
  })

  const byPath = new Map<string, Array<ExposedOperation>>()
  for (const each of allowed) byPath.set(each.path.join(' '), [...(byPath.get(each.path.join(' ')) ?? []), each.operation])
  const kept = allowed.filter(each => {
    const sharing = byPath.get(each.path.join(' ')) ?? []
    if (sharing.length < 2) return true
    const others = sharing.filter(other => other !== each.operation).map(other => other.operation)
    drop(each.operation, each.path, `\`notre ${each.path.join(' ')}\` is also ${others.join(', ')}: neither gets the path`)
    return false
  })

  const primaries = new Set(allowed.map(each => each.path.join(' ')))
  // A third-party alias outside its own group is refused first, so it can never cost another command its alias.
  const ownAliases = kept.map(each => ({
    ...each,
    aliases: pathAliasesOf(each.operation).filter(alias => {
      const refused = outsideOwnGroup(each.operation, alias)
      if (refused !== undefined) drop(each.operation, alias, refused, `notre ${each.path.join(' ')}`)
      return refused === undefined
    }),
  }))
  const aliasCount = new Map<string, number>()
  for (const each of ownAliases) for (const alias of each.aliases) aliasCount.set(alias.join(' '), (aliasCount.get(alias.join(' ')) ?? 0) + 1)
  /** Why an alias cannot be exposed, checked in the order the refusal is worded for the user. */
  const aliasRefusal = (spelled: string): string | undefined => {
    if (written.paths.has(spelled)) return `\`notre ${spelled}\` is a hand-written command`
    if (primaries.has(spelled)) return `\`notre ${spelled}\` is another command's path`
    if ((aliasCount.get(spelled) ?? 0) > 1) return `\`notre ${spelled}\` is an alias of more than one command`
    return undefined
  }
  const placed = ownAliases.map(each => ({
    ...each,
    aliases: each.aliases.filter(alias => {
      const spelled = alias.join(' ')
      const reason = aliasRefusal(spelled)
      if (reason !== undefined) drop(each.operation, alias, reason, `notre ${each.path.join(' ')}`)
      return reason === undefined
    }),
  }))
  /**
   * A verb's own one-letter alias: its word's first letter, kept only where that letter is unique among the words of its
   * level (`threads list` → `l`: nothing else under `notre threads` starts with `l`) and no declared alias there spells it.
   * This is the whole of the derivation — no reader guesses a letter from a typed word — and a verb that cannot have one
   * is reported in `dropped` with the letter it would have taken, never given a different one.
   */
  const levels = new Map<string, Set<string>>()
  const nameUnder = (prefix: ReadonlyArray<string>, word: string | undefined) => {
    if (word === undefined) return
    const key = prefix.join(' ')
    levels.set(key, (levels.get(key) ?? new Set<string>()).add(word))
  }
  for (const path of written.paths) {
    // The root’s own entry (`''`) names no word.
    if (path === '') continue
    const words = path.split(' ')
    for (let index = 0; index < words.length; index += 1) nameUnder(words.slice(0, index), words[index])
  }
  for (const path of Object.keys(commandGroups)) {
    const words = path.split(' ')
    for (let index = 0; index < words.length; index += 1) nameUnder(words.slice(0, index), words[index])
  }
  for (const command of placed) {
    const words = [...command.path]
    for (const alias of command.aliases) for (let index = 0; index < alias.length; index += 1) nameUnder(alias.slice(0, index), alias[index])
    for (let index = 0; index < words.length; index += 1) nameUnder(words.slice(0, index), words[index])
  }
  /** The letters declared as an alias at one level, from the command table and the plugin rows (`command-aliases.ts`). */
  const declaredAt = (prefix: ReadonlyArray<string>) =>
    commandAliases.declaredOnly.children(prefix.join(' ')).flatMap(child => (child.alias === undefined ? [] : [child.alias]))
  /**
   * The one-letter aliases the exposures claim (`cli.aliases` strings), each on the word it abbreviates. Resolved like
   * kernel slots, never by load order (`@notrecode/runtime-contracts/cli-aliases`): a letter a built-in command answers to
   * stays its own, and a letter two plugins claim is kept by neither until `cli.aliases` names the operation that wins.
   * A claim whose letter spells a sibling command's word is refused the same way, so a plugin never shadows one.
   */
  const claimsOf = (): ResolvedClaims => {
    // A manifest group belongs to the installed plugin's placed descendants. Claim it once, even
    // when several verbs share it. A default exposure already naming the group keeps its claim.
    const named = new Set<string>()
    for (const { operation, path } of placed) {
      if (operation.origin?.kind !== 'installed' || declaredAliasLetters(operation.cli).length === 0) continue
      const at = aliasWordPath({ path, default: operation.cli?.default === true })
      named.add(`${operation.origin.plugin}:${at.join(' ')}`)
    }
    const wanted = placed.flatMap(each => {
      const target = aliasWordPath({ path: each.path, default: each.operation.cli?.default === true })
      const requests = declaredAliasLetters(each.operation.cli).map(letter => ({ at: target, letter }))
      const origin = each.operation.origin
      if (origin?.kind === 'installed' && origin.cliGroupAliases !== undefined) {
        for (const [group, letter] of Object.entries(origin.cliGroupAliases)) {
          const key = `${origin.plugin}:${group}`
          const at = group.split(' ')
          if (named.has(key) || at.length >= each.path.length || !at.every((word, index) => each.path[index] === word)) continue
          named.add(key)
          requests.push({ at, letter })
        }
      }
      const fallback = `notre ${each.path.join(' ')}`
      return requests.flatMap(({ at, letter }) => {
        if (!isAliasLetter(letter)) {
          drop(each.operation, at, `\`${letter}\` is not one lower-case letter`, fallback)
          return []
        }
        const prefix = at.slice(0, -1)
        const word = at[at.length - 1] ?? ''
        const siblings = levels.get(prefix.join(' ')) ?? new Set<string>()
        if (letter !== word && siblings.has(letter)) {
          drop(each.operation, at, `\`notre ${letter}\` is a command of its own there: a letter never shadows one`, fallback)
          return []
        }
        return [{ at, letter, operation: each.operation.operation, plugin: pluginOf(each.operation), path: each.path }]
      })
    })
    // The letters a built-in command already answers to are claims of the same table, so a plugin cannot take one.
    const levelsReached = new Set(wanted.map(claim => claim.at.slice(0, -1).join(' ')))
    const builtIn: Array<AliasClaim> = [...levelsReached].flatMap(level =>
      commandAliases.declaredOnly.children(level).flatMap(child =>
        child.alias === undefined
          ? []
          : [
              {
                at: [...(level === '' ? [] : level.split(' ')), child.word],
                letter: child.alias,
                operation: `notre ${`${level} ${child.word}`.trim()}`,
                plugin: null,
              },
            ],
      ),
    )
    const resolved = resolveAliasClaims([...builtIn, ...wanted])
    for (const droppedClaim of resolved.dropped.filter(claim => claim.plugin !== null))
      drop(
        { operation: droppedClaim.operation, origin: { plugin: droppedClaim.plugin ?? '', kind: 'installed' } },
        droppedClaim.at,
        droppedClaim.reason,
        `notre ${droppedClaim.at.join(' ')}`,
      )
    const keptClaims = resolved.kept.filter((claim): claim is AliasClaim & { readonly path: ReadonlyArray<string> } => 'path' in claim)
    // A letter declared on an exposure whose command a hand-written row serves has nothing to attach to: say so instead
    // of dropping it without a word.
    const placedIds = new Set(placed.map(each => each.operation.operation))
    for (const operation of options.operations) {
      if (placedIds.has(operation.operation)) continue
      const path = operation.cli?.path ?? pathOf(operation.operation)
      if (!written.paths.has(path.join(' ')) && !written.replaces.has(operation.operation)) continue
      for (const letter of declaredAliasLetters(operation.cli))
        drop(
          operation,
          aliasWordPath({ path, default: operation.cli?.default === true }),
          `its command is hand-written, so declare "${letter}" on that command's own row`,
          `notre ${path.join(' ')}`,
        )
    }
    return { kept: keptClaims, clashes: resolved.clashes }
  }
  const claims = claimsOf()
  /** The letters this plan keeps at each level, so a derived first letter never takes one. */
  const declaredAtOrClaimed = (prefix: ReadonlyArray<string>) => [
    ...declaredAt(prefix),
    ...claims.kept.filter(claim => claim.at.slice(0, -1).join(' ') === prefix.join(' ')).map(claim => claim.letter),
  ]
  const aliased = placed.map(command => {
    const own = claims.kept.find(claim => claim.operation === command.operation.operation && claim.at.join(' ') === command.path.join(' '))
    // A letter the exposure declared for this very command is its shorthand, whatever its word's first letter is.
    const declared = claims.kept
      .filter(claim => claim.operation === command.operation.operation && claim.at.join(' ') !== command.path.join(' '))
      .map(claim => ({ letter: claim.letter, at: claim.at }))
    if (own !== undefined) return { ...command, alias: own.letter, declared }
    // Only a verb under a group: a top-level word is a group, whose alias its own declaration names (`commandGroupAliases`).
    if (command.path.length < 2) return { ...command, alias: undefined, declared }
    const word = command.path[command.path.length - 1] ?? ''
    const prefix = command.path.slice(0, -1)
    const letter = word[0] ?? ''
    const siblings = levels.get(prefix.join(' ')) ?? new Set<string>()
    const rivals = [...siblings].filter(sibling => sibling !== word && sibling[0] === letter).sort()
    const claimed = declaredAtOrClaimed(prefix)
    const reason = aliasReason({ letter, prefix, siblings, rivals, claimed })
    if (reason === undefined) return { ...command, alias: letter, declared }
    withheld.push({ path: command.path.join(' '), alias: letter, reason })
    return { ...command, alias: undefined, declared }
  })
  return { placed: aliased, dropped, withheld, clashes: claims.clashes, claims: claims.kept }
}

/** The one-letter aliases the placed verbs derive and the exposures claim, without building a single flag: argv expansion reads these. */
const commandAliasesOf = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) =>
  placeCommands(options).placed.flatMap(each => [
    ...(each.alias === undefined ? [] : [{ path: each.path.join(' '), alias: each.alias }]),
    ...each.declared.map(claim => ({ path: claim.at.join(' '), alias: claim.letter })),
  ])

/** The letters two plugins claimed with no one to settle them: help and `notre ops exposed` name each with its fix. */
const aliasClashes = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) => placeCommands(options).clashes

/** Operation id → the word a letter configured for it answers at (`{"i": "inbox.list"}` → `i` under the root). */
const aliasTargets = (options: { readonly operations: ReadonlyArray<ExposedOperation> }): Readonly<Record<string, { readonly path: ReadonlyArray<string> }>> =>
  Object.fromEntries(placedCommands(options).map(command => [command.exposed.operation, { path: command.aliasTarget }] as const))

/** The paths kept by the clash policy are enough for typo suggestions; no flag or positional schema needs compiling. */
const commandPaths = (operations: ReadonlyArray<ExposedOperation>) => placeCommands({ operations }).placed.flatMap(each => [each.path, ...each.aliases])

/** The plan's placed commands as command records, without compiling a single flag. */
const asCommands = (placed: ReturnType<typeof placeCommands>['placed']): ReadonlyArray<GeneratedCommand> =>
  placed.map((each): GeneratedCommand => ({
    path: each.path,
    aliases: each.aliases,
    alias: each.alias,
    aliasTarget: aliasWordPath({ path: each.path, default: each.operation.cli?.default === true }),
    declared: each.declared,
    exposed: each.operation,
    fields: [],
    flagAliases: {},
    positionals: [],
    positional: undefined,
    confirmKey: undefined,
    previewFirst: false,
    destructive: each.operation.destructive,
    idLists: {},
    idRows: {},
    verdict: each.operation.cli?.verdict,
    default: each.operation.cli?.default === true,
  }))

/**
 * The placed commands without compiling a single flag: `notre --help` lists a path, its aliases and its summary, and
 * `fieldsOf` over every operation was 166 ms of a 480 ms root help. Only a screen that never prints a flag may read
 * this plan (`helpTiers.render`): the parser needs the real one, field by field.
 */
const placedCommands = (options: {
  readonly operations: ReadonlyArray<ExposedOperation>
  readonly handWritten?: HandWritten
}): ReadonlyArray<GeneratedCommand> => asCommands(placeCommands(options).placed)

/**
 * Everything argv expansion, `--help` and a configured letter need, from **one** plan: the paths a word can name, the
 * letters the placed verbs derive and the exposures claim, the word a configured operation id answers at, and the
 * clashes. A `notre` start reads all four before it parses, so deriving them once keeps that read cheap.
 */
const declarations = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) => {
  const plan = placeCommands(options)
  const commands = asCommands(plan.placed)
  return {
    paths: plan.placed.flatMap(each => [each.path, ...each.aliases]),
    aliases: plan.placed.flatMap(each => [
      ...(each.alias === undefined ? [] : [{ path: each.path.join(' '), alias: each.alias }]),
      ...each.declared.map(claim => ({ path: claim.at.join(' '), alias: claim.letter })),
    ]),
    targets: Object.fromEntries(commands.map(command => [command.exposed.operation, { path: command.aliasTarget }] as const)),
    clashes: plan.clashes,
  }
}

/** Build flags only for the placed commands in the requested group, or all commands when no group is named. */
const planCommands = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten; readonly group?: string }) => {
  const exposed = new Set(options.operations.map(each => each.operation))
  const under = (path: ReadonlyArray<string>) => options.group === undefined || path[0] === options.group
  return placeCommands(options)
    .placed.filter(each => under(each.path) || each.aliases.some(under))
    .map(each => commandOf({ ...each, exposed }))
}

/**
 * The command one operation's words parse against: its generated command, or, where a hand-written command serves the
 * operation (`notre checkpoints rewind`), the one the generator would have built at its id's path. A plugin's `/` command
 * reads its flags and arguments with it, so typed words follow the operation's own `notre` grammar either way.
 */
const forOperation = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly operation: string }): GeneratedCommand | undefined => {
  const placed = planCommands({ operations: options.operations }).find(command => command.exposed.operation === options.operation)
  if (placed !== undefined) return placed
  const operation = options.operations.find(each => each.operation === options.operation)
  if (operation === undefined) return undefined
  const exposed = new Set(options.operations.map(each => each.operation))
  return commandOf({ operation, path: pathOf(operation.operation), aliases: [], exposed, alias: undefined, declared: [] })
}

/** What the clash policy left out, each with its reason and the way to run it anyway. */
const droppedCommands = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) =>
  placeCommands(options).dropped

/** The verbs that take no shorthand, each with the letter it would have taken and why it kept none. */
const withheldAliases = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly handWritten?: HandWritten }) =>
  placeCommands(options).withheld

/** Table rows for the generated commands, so `notre guide commands`, completion and the REPL read them like the rest. */
const generatedEntries = (commands: ReadonlyArray<GeneratedCommand>): ReadonlyArray<CommandEntry> =>
  commands.flatMap(command => {
    const own = command.path.join(' ')
    // A declared default (`cli.default`) is also the group word a bare call runs it from (`notre inbox` IS `notre inbox list`),
    // so the table names both paths: a page that tells someone to run `notre inbox` is telling them a command it lists.
    const bare = command.default && command.path.length > 1 ? [command.path.slice(0, -1).join(' ')] : []
    return [own, ...bare].map(spelled => {
      const row: CommandEntry = {
        path: spelled,
        summary: summaryOf(command),
        target: { kind: 'operations', operations: [command.exposed.operation] },
        json: jsonShape(command.exposed.operation),
        generated: true,
      }
      // The letter this command answers to rides with its row, on whichever path it abbreviates: its own word, or the
      // group word an exposure claimed for a group default (`inbox` → `i`).
      const letter = spelled === own ? command.alias : command.declared.find(claim => claim.at.join(' ') === spelled)?.letter
      const aliased: CommandEntry = letter === undefined ? row : { ...row, alias: letter }
      if (command.positional === undefined || command.idLists[command.positional.flag] === undefined) return aliased
      const list = command.idLists[command.positional.flag] ?? ''
      const rows = command.idRows[command.positional.flag]
      return { ...aliased, complete: rows === undefined ? { list } : { list, rows } }
    })
  })

/**
 * The exposed operations no generated command serves, each with the hand-written command that stands in for it: the
 * one at the path the generator would have used (the exposure's `cli.path`, else the id's), or one that `replaces` it.
 */
const overrides = (options: { readonly operations: ReadonlyArray<ExposedOperation>; readonly table?: ReadonlyArray<CommandEntry> }) => {
  const table = options.table ?? commandTable
  const plan = placeCommands({ operations: options.operations, handWritten: handWritten(table) })
  const generated = new Set(plan.placed.map(command => command.operation.operation))
  const refused = new Set(plan.dropped.filter(each => !each.alias).map(each => each.operation))
  return options.operations
    .filter(operation => !generated.has(operation.operation) && !refused.has(operation.operation))
    .map(operation => {
      const path = (operation.cli?.path ?? pathOf(operation.operation)).join(' ')
      const by = table.find(entry => entry.path === path || (entry.replaces ?? []).includes(operation.operation))?.path
      return { operation: operation.operation, by: by ?? null }
    })
}

/** Exposed operations → command plan, and the table rows and help text that describe it. */
export const exposedPlan = {
  pathOf,
  handWritten,
  commands: planCommands,
  forOperation,
  placed: placedCommands,
  paths: commandPaths,
  aliases: commandAliasesOf,
  declarations,
  aliasClashes,
  aliasTargets,
  withheld: withheldAliases,
  dropped: droppedCommands,
  overrides,
  entries: generatedEntries,
}
