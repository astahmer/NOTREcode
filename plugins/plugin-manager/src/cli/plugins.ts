import {
  cellWidth,
  Caller,
  Confirm,
  defineCliCommand,
  failure,
  installationOf,
  Output,
  padToWidth,
  readInput,
  render,
  truncateToWidth,
} from '@notrecode/cli-plugin'
import { Effect, Schema, Terminal } from 'effect'
import {
  type FileChange,
  type GenerationChange,
  onboardingStatus,
  type OnboardingStepStatus,
  type PluginSummary,
  pluginsConfigure,
  pluginsDisable,
  pluginsEnable,
  pluginsInfo,
  pluginsInstall,
  pluginsList,
  pluginsPermissions,
  type PluginPermissionsMissing,
  pluginsRemove,
  pluginsUpdate,
  type Requirement,
} from '../contracts.ts'
import { stepWords } from '../step-words.ts'
import { runSteps } from './setup-walk.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The plugin manager's own commands: the plugin group's verbs (`list`, `info`, `install`, …, `onboarding`). What they
 * read about this installation — its command manifest — comes from `CliInstallation`, so nothing here imports the app.
 * `revert` and `forget` are not here: they call the plugin host directly, which is the boot the CLI owns.
 */

const glyphs = {
  enabled: '●',
  'settings-only': '·',
  'not-installed': '○',
  disabled: '○',
  failed: '✕',
  pending: '◌',
} satisfies Readonly<Record<PluginSummary['status'], string>>
/** The same state in words: the glyph is a scan aid, so a row says what it means even where nothing is styled. */
const stateWords = {
  enabled: 'enabled',
  'settings-only': 'settings only',
  'not-installed': 'not installed',
  disabled: 'disabled',
  failed: 'failed',
  pending: 'pending',
} satisfies Record<PluginSummary['status'], string>

/**
 * How many columns a row may use: the terminal's own width, or 80 when stdout is not a terminal (a pipe reports none),
 * so what a script captures is as bounded as what a person reads.
 */
const frameWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns.pipe(Effect.orElseSucceed(() => 0))

  return columns > 0 ? columns : 80
})

/** One row's column widths, each the widest cell plus one space so two cells never touch. */
interface RowColumns {
  readonly id: number
  readonly kind: number
  readonly version: number
}

const widest = (cells: ReadonlyArray<string>): number => Math.max(...cells.map(cell => cellWidth(cell))) + 2

const versionOf = (plugin: PluginSummary): string => plugin.version ?? '-'

/**
 * Below this many columns a description is one or two words and reads worse than none, so that row leaves it whole to
 * `notre plugins info <id>`. `plugins discover` draws the same line higher (24) because its head is only an id and a state;
 * here the id, the kind, the version and the state take 58 cells of a pipe's 80, and a taller floor would print no
 * description anywhere.
 */
const descriptionRoom = 20

/**
 * One plugin on one line: the glyph, the id, where it comes from (`builtin`, `installed`, `hot`), its version, the state
 * in words and what the plugin does — the description is the only cell that yields, cut with `…` at the room the rest of
 * the row leaves it. A frame too narrow for the head moves the identity onto a second line instead of cutting an id or a
 * version; `notre plugins info <id>` (and `--json`) has the description whole.
 */
const rowLines = (plugin: PluginSummary, columns: RowColumns, frame: number): ReadonlyArray<string> => {
  const state = stateWords[plugin.status]
  const glyph = glyphs[plugin.status]
  const head = `${glyph} ${padToWidth(plugin.id, columns.id, 'left')}${padToWidth(plugin.kind, columns.kind, 'left')}${padToWidth(versionOf(plugin), columns.version, 'left')}${state}`
  if (cellWidth(head) > frame) return [`${glyph} ${plugin.id}  ${state}`, `    ${plugin.kind} ${versionOf(plugin)}`]
  // The space that separates the description from the state is part of the row, so what is left beside it is its room.
  const room = frame - cellWidth(head) - 1
  if (plugin.description === '' || room < descriptionRoom) return [head]
  return [`${head} ${truncateToWidth(plugin.description, room)}`]
}

/**
 * `plugins list` counts what the configuration asked for, not what is serving: a plugin whose file stopped loading is
 * still configured on, and its row already says `is enabled but not serving`. Summing it out read `0 of 1 enabled`
 * under a row that said the opposite. The count is the config's; what did not load gets its own clause.
 */
const notServing = (plugins: ReadonlyArray<PluginSummary>) => {
  const failed = plugins.filter(plugin => plugin.status === 'failed').length
  return failed === 0 ? '' : ` · ${failed} not serving`
}

const describeGeneration = (generation: GenerationChange) => {
  const parts = [...generation.added.map(id => `+${id}`), ...generation.removed.map(id => `-${id}`), ...generation.changed.map(id => `~${id}`)]
  return `generation ${generation.generation}${parts.length === 0 ? ' (no plugin changed)' : `: ${parts.join(' ')}`}`
}

/** What a change wrote and what it loaded: every path shows what changed (golden rule 4). */
const describeChanges = Effect.fn('describe changes')(function* (files: ReadonlyArray<FileChange>, generation: GenerationChange) {
  const out = yield* Output
  for (const file of files) yield* out.line(`  ${file.file}: ${file.change}`)
  yield* out.line(`  ${describeGeneration(generation)}`)
})

/**
 * A plugin change boots the runtime anyway, so it also refreshes the generated-command manifest: the next `notre --help`
 * lists what the plugin added or removed, and help itself never has to boot (or write) again. A remote change runs on
 * another installation's server, whose own manifest follows there; this one is left alone.
 */
/** A plugin or pack change boots the runtime anyway, so each of these loads the installation's plugins once. */
const bootedProfile = () => Effect.succeed({ pluginLoad: 'once' as const, value: undefined })

const changed = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(body, value => Effect.as(installationOf.pipe(Effect.flatMap(installation => installation.refreshManifest)), value))

/** `plugins list` flags: none. */
export const list = defineCliCommand({
  args: Schema.Struct({
    query: Schema.optionalKey(Schema.String.annotate({ description: 'Filter by id, name or description.' })),
  }),
  flags: Schema.Struct({}),
  prepare: bootedProfile,
  run: ({ args }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const plugins = yield* caller.invoke(pluginsList, args.query === undefined ? {} : { query: args.query })
      yield* render(
        plugins,
        Effect.gen(function* () {
          if (plugins.length === 0) return yield* out.line(`no plugin matches ${args.query ?? ''}`)
          const frame = yield* frameWidth
          const columns: RowColumns = {
            id: widest(plugins.map(plugin => plugin.id)),
            kind: widest(plugins.map(plugin => plugin.kind)),
            version: widest(plugins.map(versionOf)),
          }
          for (const plugin of plugins) {
            for (const line of rowLines(plugin, columns, frame)) yield* out.line(line)
            for (const requirement of plugin.missing) yield* out.line(`    needs ${describeRequirement(requirement)}`)
            for (const line of plugin.diagnostics) yield* out.line(`    ${line}`)
            if (plugin.onboarding > 0) yield* out.line(`    ${TextKit.plural({ count: plugin.onboarding, one: 'setup step' })} to go: notre setup`)
          }
          const configuredOn = plugins.filter(plugin => plugin.status !== 'disabled').length
          const setup = plugins.filter(plugin => plugin.onboarding > 0).length
          const unmet = plugins.filter(plugin => plugin.missing.length > 0).length
          yield* out.status(
            [
              `${configuredOn} of ${plugins.length} enabled${notServing(plugins)}`,
              ...(setup === 0 ? [] : [`${setup} with setup steps to go: \`notre setup\``]),
              ...(unmet === 0 ? [] : [`${unmet} missing a requirement: \`notre plugins info <id>\``]),
              '`notre plugins info <id>` for one plugin',
            ].join('; '),
          )
        }),
      )
    }),
})

/** `greeter: wants ^2.0.0, found 1.0.0 → fix`, or `greeter: fix` when the requirement has no version or resource amount. */
const describeRequirement = (requirement: Requirement) =>
  requirement.wanted === undefined
    ? `${requirement.id}: ${requirement.fix}`
    : `${requirement.id}: wants ${requirement.wanted}, found ${requirement.found ?? 'unknown'} → ${requirement.fix}`

const stepLine = (step: OnboardingStepStatus) =>
  `${step.status === 'done' ? '✓' : step.status === 'unavailable' ? '–' : '◻'} ${step.title}${step.optional ? ' (optional)' : ''}${step.status === 'done' ? '' : ` — ${stepWords(step)}`}`

/**
 * One plugin. The clash-policy lines (`notre <path> dropped: …`) come from this CLI's own manifest, so they stay local:
 * over `--remote` they describe what this installation generates, which is also what the caller reads.
 */
export const info = defineCliCommand({
  args: Schema.Struct({
    id: Schema.String.annotate({ description: 'Plugin id (`notre plugins list`).' }),
  }),
  flags: Schema.Struct({}),
  prepare: bootedProfile,
  run: ({ args }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const installation = yield* installationOf
      const info = yield* caller.invoke(pluginsInfo, { id: args.id })
      const dropped = yield* installation.manifestDiagnostics(info.exposes)
      const detail = dropped.length === 0 ? info : { ...info, diagnostics: [...info.diagnostics, ...dropped] }
      yield* render(
        detail,
        Effect.gen(function* () {
          yield* out.line(`${glyphs[detail.status]} ${detail.name} (${detail.id}) ${detail.version ?? ''}`.trimEnd())
          if (detail.description !== '') yield* out.line(detail.description)
          yield* out.line(`kind      ${detail.kind}`)
          yield* out.line(`status    ${detail.status}`)
          yield* out.line(`source    ${detail.source}`)
          if (detail.lock !== null)
            yield* out.line(`integrity ${detail.lock.integrity}${detail.lock.resolved.commit === undefined ? '' : ` @ ${detail.lock.resolved.commit}`}`)
          if (detail.exposes.length > 0) yield* out.line(`exposes   ${detail.exposes.join(', ')}`)
          if (detail.calls.length > 0) yield* out.line(`calls     ${detail.calls.join(', ')}`)
          if (detail.permissions.length > 0) yield* out.line(`uses      ${detail.permissions.join(', ')}`)
          if (detail.requires.length > 0) yield* out.line(`requires  ${detail.requires.join(', ')}`)
          for (const requirement of detail.missing) yield* out.line(`missing   ${describeRequirement(requirement)}`)
          const settings = detail.settings.installation
          yield* out.line(
            `installation config: enabled ${settings.enabled ?? 'default'}${settings.config === null ? '' : `, config ${JSON.stringify(settings.config)}`}`,
          )
          if (detail.settings.project !== null)
            yield* out.line(
              `project config: enabled ${detail.settings.project.enabled ?? 'default'}${
                detail.settings.project.config === null ? '' : `, config ${JSON.stringify(detail.settings.project.config)}`
              }`,
            )
          if (detail.configSchema !== null)
            yield* out.line(
              `config    ${detail.config === null ? '(defaults)' : JSON.stringify(detail.config)}; schema: notre plugins info ${detail.id} --json`,
            )
          for (const step of detail.steps) yield* out.line(stepLine(step))
          for (const line of detail.diagnostics) yield* out.line(`! ${line}`)
        }),
      )
    }),
})

interface GrantOptions {
  /** `--grant`, repeatable. */
  readonly grant: ReadonlyArray<string>
  /** `--yes`: accept what the plugin requests without asking. */
  readonly yes: boolean
}

/**
 * Runs a change with the permissions given on the command line; when the plugin requests more, lists them and asks once
 * (`--yes` accepts, a pipe or `--json` fails with the flags to pass), then runs it again with them granted.
 */
const withGrant = <A, E extends { readonly _tag: string }, R>(options: GrantOptions, change: (grant: ReadonlyArray<string>) => Effect.Effect<A, E, R>) =>
  change(options.grant).pipe(
    Effect.catchIf(
      (error): error is Extract<E, PluginPermissionsMissing> => error._tag === 'PluginPermissionsMissing',
      missing =>
        Effect.gen(function* () {
          const out = yield* Output
          const confirm = yield* Confirm
          yield* out.line(`${missing.id} asks for:`)
          for (const token of missing.missing) yield* out.line(`  ${token}`)
          const flags = missing.missing.map(token => `--grant '${token}'`).join(' ')
          const accepted = yield* confirm({
            yes: options.yes,
            question: `Grant ${missing.id} these permissions? It runs isolated with exactly what you grant.`,
            unattended: {
              message: `${missing.id} needs permissions that were not granted: ${missing.missing.join(', ')}`,
              hint: `Re-run with ${flags}, or --yes to accept them.`,
            },
          })
          if (!accepted) return yield* failure(`${missing.id} was not changed`, `Re-run with ${flags} once you accept them.`)
          return yield* change([...options.grant, ...missing.missing])
        }),
    ),
  )

export const permissions = defineCliCommand({
  args: Schema.Struct({
    id: Schema.optionalKey(Schema.String.annotate({ description: 'Plugin id; default: every plugin.' })),
  }),
  flags: Schema.Struct({}),
  prepare: bootedProfile,
  run: ({ args }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const rows = yield* caller.invoke(pluginsPermissions, args.id === undefined ? {} : { id: args.id })
      yield* render(
        rows,
        Effect.gen(function* () {
          const shown = args.id === undefined ? rows.filter(row => row.kind !== 'builtin') : rows
          if (shown.length === 0) return yield* out.line('no installed plugins or plugin files; built-ins run in-process (notre plugins permissions <id>)')
          for (const row of shown) {
            yield* out.line(`${row.id}\t${row.tier}\t${row.kind}`)
            for (const token of row.granted) yield* out.line(`  granted  ${token}`)
            for (const token of row.missing) yield* out.line(`  missing  ${token}`)
            yield* out.line(`  ${row.note}`)
          }
        }),
      )
    }),
})

const nextSteps = Effect.fn('next steps')(function* (steps: ReadonlyArray<OnboardingStepStatus>) {
  const out = yield* Output
  const pending = steps.filter(step => step.status !== 'done')
  if (pending.length === 0) return
  yield* out.line('setup:')
  for (const step of pending) yield* out.line(`  ${stepLine(step)}`)
  yield* out.status('run `notre setup` to go through them')
})

const installWith = (options: {
  readonly source: string
  readonly path: string | undefined
  readonly disabled: boolean
  readonly onboard: boolean
  readonly grant: ReadonlyArray<string>
  readonly yes: boolean
}) =>
  changed(
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const result = yield* withGrant(options, grant =>
        caller.invokeTyped(pluginsInstall, {
          source: options.source,
          ...(options.path === undefined ? {} : { path: options.path }),
          ...(options.disabled ? { enable: false } : {}),
          ...(grant.length === 0 ? {} : { grant }),
        }),
      )
      yield* render(
        result,
        Effect.gen(function* () {
          yield* out.line(`installed ${result.id} ${result.version} (${result.lock.integrity.slice(0, 19)}…)${options.disabled ? ', disabled' : ''}`)
          yield* describeChanges(result.files, result.generation)
          if (!options.onboard) yield* nextSteps(result.onboarding)
        }),
      )
      if (options.onboard && result.onboarding.some(step => step.status !== 'done')) yield* walkOnboarding(caller, result.id)
    }),
  )

/**
 * The steps after an install: the prompts and answers stay on the terminal's side, and each step's operation runs where
 * `--remote` pointed (the caller's own kernel here, the installation's server there).
 */
const walkOnboarding = (caller: typeof Caller.Service, plugin: string) => runSteps({ calls: caller, plugin })

const sourceArgument = Schema.String.annotate({
  description:
    'A local directory (./plugin), a git URL (github:owner/repo#tag, git+https://…, …/repo.git), a tarball URL (https://…/plugin.tgz) or an npm package (name, @scope/name, npm:<spec>).',
})

const grantFlag = Schema.optionalKey(
  Schema.Array(Schema.String).annotate({
    description: 'Accept one permission (fs.read:<path>, fs.write:<path>, process, net, secret:<ALIAS>, operation:<id>, trusted); repeatable.',
  }),
)

const yesFlag = Schema.optionalKey(Schema.Boolean.annotate({ description: 'Accept every permission the plugin requests without asking.' }))

export const install = defineCliCommand({
  args: Schema.Struct({ source: sourceArgument }),
  flags: Schema.Struct({
    path: Schema.optionalKey(Schema.String.annotate({ description: 'Subdirectory of the source that holds the plugin.' })),
    disabled: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Install without enabling it.' })),
    grant: grantFlag,
    yes: yesFlag,
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    installWith({
      source: args.source,
      path: flags.path,
      disabled: flags.disabled === true,
      onboard: false,
      grant: flags.grant ?? [],
      yes: flags.yes === true,
    }),
})

export const add = defineCliCommand({
  args: Schema.Struct({ source: sourceArgument }),
  flags: Schema.Struct({
    path: Schema.optionalKey(Schema.String.annotate({ description: 'Subdirectory of the source that holds the plugin.' })),
    grant: grantFlag,
    yes: yesFlag,
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    installWith({ source: args.source, path: flags.path, disabled: false, onboard: true, grant: flags.grant ?? [], yes: flags.yes === true }),
})

const updateWith = (options: {
  readonly id: string | undefined
  readonly grant: ReadonlyArray<string>
  readonly yes: boolean
  readonly acceptMovedTag: boolean
}) =>
  changed(
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const results = yield* withGrant(options, grant =>
        caller.invokeTyped(pluginsUpdate, {
          ...(options.id === undefined ? {} : { id: options.id }),
          ...(grant.length === 0 ? {} : { grant }),
          ...(options.acceptMovedTag ? { acceptMovedTag: true } : {}),
        }),
      )
      yield* render(
        results,
        Effect.gen(function* () {
          if (results.length === 0) return yield* out.line('no installed plugins to update')
          for (const each of results) {
            yield* out.line(each.changed ? `${each.id}: ${each.from.slice(0, 19)}… → ${each.to.slice(0, 19)}…` : `${each.id}: up to date`)
            for (const saved of each.kept ?? []) yield* out.line(saved.change)
          }
        }),
      )
    }),
  )

export const update = defineCliCommand({
  args: Schema.Struct({
    id: Schema.optionalKey(Schema.String.annotate({ description: 'Plugin id; default: every installed plugin.' })),
  }),
  flags: Schema.Struct({
    grant: grantFlag,
    yes: yesFlag,
    'accept-moved-tag': Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Take the new commit of a git tag that moved since it was installed (refused otherwise).' }),
    ),
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) => updateWith({ id: args.id, grant: flags.grant ?? [], yes: flags.yes === true, acceptMovedTag: flags['accept-moved-tag'] === true }),
})

export const remove = defineCliCommand({
  args: Schema.Struct({
    id: Schema.String.annotate({ description: 'Plugin id (`notre plugins list`).' }),
  }),
  flags: Schema.Struct({ yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Remove without asking.' })) }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    changed(
      Effect.gen(function* () {
        const caller = yield* Caller
        const confirm = yield* Confirm
        const out = yield* Output
        // Ask whether the plugin exists before asking to confirm: a failed install rolls its files back, and answering
        // "removing hello needs a confirmation" for something `plugins list` does not show was two answers that disagreed.
        yield* caller.invoke(pluginsInfo, { id: args.id })
        const accepted = yield* confirm({
          yes: flags.yes === true,
          question: `Remove ${args.id}? Its files, lock entry and settings are deleted.`,
          unattended: { message: `removing ${args.id} needs a confirmation`, hint: `Re-run \`notre plugins remove ${args.id} --yes\`.` },
        })
        if (!accepted) return yield* failure(`${args.id} stays installed`, `Run \`notre plugins disable ${args.id}\` to keep it but unload it.`)
        const result = yield* caller.invoke(pluginsRemove, { id: args.id, confirm: true } as const)
        yield* render(
          result,
          Effect.gen(function* () {
            yield* out.line(`removed ${result.id}`)
            yield* describeChanges(result.files, result.generation)
          }),
        )
      }),
    ),
})

const projectTrustHint = Effect.fn('project trust hint')(function* (remote: boolean) {
  const out = yield* Output
  yield* out.line(
    remote
      ? 'If the next command still shows the old value, run notre trust status, then notre trust on the server in its project to review and load the changed config.'
      : 'If the next command still shows the old value, run notre trust status, then notre trust in this project to review and load the changed config.',
  )
})

const toggle = (options: {
  readonly id: string
  readonly project: boolean
  readonly inProfile?: boolean
  readonly enabled: boolean
  readonly grant: ReadonlyArray<string>
  readonly yes: boolean
  readonly withDependents?: boolean
}) =>
  changed(
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const scope = options.inProfile === true ? ('profile' as const) : options.project ? ('project' as const) : ('installation' as const)
      const input = { id: options.id, scope }
      const result = options.enabled
        ? yield* withGrant(options, grant => caller.invokeTyped(pluginsEnable, { ...input, ...(grant.length === 0 ? {} : { grant }) }))
        : yield* caller.invoke(pluginsDisable, options.withDependents === true ? { ...input, withDependents: true } : input)
      yield* render(
        result,
        Effect.gen(function* () {
          yield* out.line(
            `${options.enabled ? 'enabled' : 'disabled'} ${(result.turnedOff ?? [result.id]).join(', ')}${options.inProfile === true ? ' in your profile' : options.project ? ' for this project' : ''}`,
          )
          yield* describeChanges(result.files, result.generation)
          for (const followUp of result.followUps ?? []) yield* out.line(`${followUp.message} Next: ${followUp.next}`)
          if ((result.turnedOff ?? []).length > 1) yield* out.line(`Undo: ${(result.turnedOff ?? []).map(id => `notre plugins enable ${id}`).join(' && ')}`)
          if (options.project) yield* projectTrustHint(caller.remote)
        }),
      )
    }),
  )

const projectScopeFlag = Schema.optionalKey(
  Schema.Boolean.annotate({ description: "Write this project's .notrecode/config.json instead of the installation's." }),
)

const inProfileFlag = Schema.optionalKey(
  Schema.Boolean.annotate({ description: "Save the switch in the active user profile's own file, so it travels with the profile." }),
)

const pluginIdArgument = Schema.String.annotate({ description: 'Plugin id (`notre plugins list`).' })

export const enable = defineCliCommand({
  args: Schema.Struct({ id: pluginIdArgument }),
  flags: Schema.Struct({ project: projectScopeFlag, 'in-profile': inProfileFlag, grant: grantFlag, yes: yesFlag }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    toggle({
      id: args.id,
      project: flags.project === true,
      inProfile: flags['in-profile'] === true,
      enabled: true,
      grant: flags.grant ?? [],
      yes: flags.yes === true,
    }),
})

export const disable = defineCliCommand({
  args: Schema.Struct({ id: pluginIdArgument }),
  flags: Schema.Struct({
    project: projectScopeFlag,
    'in-profile': inProfileFlag,
    'with-dependents': Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Also disable the plugins that require it (`notre plugins impact <id>` lists them).' }),
    ),
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    toggle({
      id: args.id,
      project: flags.project === true,
      inProfile: flags['in-profile'] === true,
      enabled: false,
      grant: [],
      yes: false,
      withDependents: flags['with-dependents'] === true,
    }),
})

export const configure = defineCliCommand({
  args: Schema.Struct({
    id: pluginIdArgument,
    config: Schema.optionalKey(Schema.String.annotate({ description: 'The config as JSON, or - to read it from stdin.' })),
  }),
  flags: Schema.Struct({
    project: projectScopeFlag,
    reset: Schema.optionalKey(Schema.Boolean.annotate({ description: "Remove the config: the plugin's defaults apply." })),
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    changed(
      Effect.gen(function* () {
        const caller = yield* Caller
        const out = yield* Output
        if (flags.reset !== true && args.config === undefined)
          return yield* failure(
            `no config given for ${args.id}`,
            `Pass the config as JSON (or - for stdin), or --reset for the defaults; \`notre plugins info ${args.id} --json\` shows its configSchema.`,
            'missing_required',
          )
        const text = flags.reset === true ? 'null' : yield* readInput(args.config ?? '')
        const config = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(Schema.Json)))(text).pipe(
          Effect.mapError(error =>
            failure(`the config is not JSON: ${error.message}`, 'Quote it for the shell: notre plugins configure <id> \'{"key":"value"}\'.', 'invalid_value'),
          ),
        )
        const result = yield* caller.invoke(pluginsConfigure, { id: args.id, config, ...(flags.project === true ? { scope: 'project' as const } : {}) })
        yield* render(
          result,
          Effect.gen(function* () {
            yield* out.line(`configured ${result.id}${flags.project === true ? ' for this project' : ''}`)
            yield* describeChanges(result.files, result.generation)
            if (flags.project === true) yield* projectTrustHint(caller.remote)
          }),
        )
      }),
    ),
})

export const onboarding = defineCliCommand({
  args: Schema.Struct({ id: pluginIdArgument }),
  flags: Schema.Struct({}),
  prepare: bootedProfile,
  run: ({ args }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const report = yield* caller.invoke(onboardingStatus, { plugin: args.id })
      const out = yield* Output
      yield* render(report, report.steps.length === 0 ? out.line(`No onboarding steps for ${args.id}.`) : nextSteps(report.steps))
    }),
})
