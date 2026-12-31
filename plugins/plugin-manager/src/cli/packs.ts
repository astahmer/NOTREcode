import { Caller, Confirm, defineCliCommand, failure, installationOf, Output, readInput, render } from '@notrecode/cli-plugin'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  AnyPack,
  type PackApplyResult,
  type PackPlan,
  packsExport,
  packsInstall,
  packsPreview,
  packsUpdate,
  type PlanItem,
  type Unmapped,
} from '../contracts.ts'

/**
 * The pack group: `preview`, `install`, `update` and `export`, transplanted from the CLI with the services a contribution
 * is handed. A pack is applied through its operations, so what a change needs about this installation is its home
 * (`--save`) and its command manifest (`refreshManifest`), which `CliInstallation` answers.
 */

/**
 * A pack change boots the runtime anyway, so it also refreshes the generated-command manifest: the next `notre --help`
 * lists what the pack added or removed. A remote change runs on another installation's server, whose own manifest
 * follows there; this one is left alone.
 */
/** A plugin or pack change boots the runtime anyway, so each of these loads the installation's plugins once. */
const bootedProfile = () => Effect.succeed({ pluginLoad: 'once' as const, value: undefined })

const changed = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(body, value => Effect.as(installationOf.pipe(Effect.flatMap(installation => installation.refreshManifest)), value))

const decodePack = Schema.decodeUnknownEffect(Schema.fromJsonString(AnyPack))

const pastTense = { add: 'added', change: 'changed', remove: 'removed', skip: 'skipped' } as const

const marks = { add: '+', change: '~', unchanged: '=', remove: '-', skip: '!' } satisfies Readonly<Record<PlanItem['action'], string>>

/**
 * What a pack argument names: `-` or a `.json` file is a document (a `marketplace.json` is a source), an existing
 * directory or a git/npm URL is a source, anything else a pack name.
 */
const selectorOf = Effect.fn('selector of')(function* (options: {
  readonly pack: string
  readonly plugin?: string | undefined
  readonly path?: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const extra = { ...(options.plugin === undefined ? {} : { plugin: options.plugin }), ...(options.path === undefined ? {} : { path: options.path }) }
  const isDocument = options.pack === '-' || (options.pack.endsWith('.json') && path.basename(options.pack) !== 'marketplace.json')
  if (isDocument) {
    const pack = yield* decodePack(options.pack === '-' ? yield* readInput('-') : yield* fs.readFileString(options.pack)).pipe(
      Effect.mapError(error =>
        failure(`${options.pack} is not a pack: ${error.message}`, 'Export one with `notre packs export <name>` to see the format.', 'invalid_value'),
      ),
    )
    return { pack }
  }
  const isSource = (yield* fs.exists(options.pack)) || /^(?:github:|git\+|git@|https?:\/\/|npm:|file:\/\/)/.test(options.pack)

  return isSource ? { source: options.pack, ...extra } : { name: options.pack }
})

const planLines = Effect.fn('plan lines')(function* (plan: { readonly items: ReadonlyArray<PlanItem>; readonly unmapped: ReadonlyArray<Unmapped> }) {
  const out = yield* Output
  for (const item of plan.items)
    yield* out.line(
      `  ${marks[item.action]} ${item.kind.padEnd(7)} ${item.detail}${item.operation === null || item.action === 'unchanged' ? '' : `  [${item.operation}]`}${item.reason === null ? '' : `\n      ${item.reason}`}`,
    )
  if (plan.unmapped.length > 0) {
    yield* out.line(`  not mapped (${plan.unmapped.length}):`)
    for (const each of plan.unmapped) yield* out.line(`  ? ${each.part}: ${each.reason}\n      ${each.hint}`)
  }
})

const planHeader = (plan: PackPlan) =>
  `${plan.installed ? 'update' : 'install'} ${plan.origin === 'claude-code' ? 'Claude Code plugin' : 'pack'} ${plan.pack}${plan.version === null ? '' : `@${plan.version}`}${plan.source === null ? '' : ` from ${plan.source}`}`

/** What a plan would do, and what a change did: `install`/`updated` reads as a result, `preview:` never does. */
const showPlan = Effect.fn('show plan')(function* (plan: PackPlan) {
  const out = yield* Output
  yield* out.line(planHeader(plan))
  yield* planLines(plan)
  for (const warning of plan.warnings) yield* out.line(`  warning: ${warning}`)
})

/**
 * A preview lists the plan and claims no result: it says it is a preview, and names the one command that applies it
 * (the same argument the reader typed, so it is copyable). A write prints `installed pack …` and its undo instead.
 */
const showPreview = Effect.fn('show preview')(function* (plan: PackPlan, argument: string) {
  const out = yield* Output
  yield* out.line(`preview: ${planHeader(plan)}`)
  yield* planLines(plan)
  for (const warning of plan.warnings) yield* out.line(`  warning: ${warning}`)
  yield* out.status(`nothing applied yet: \`notre packs ${plan.installed ? 'update' : 'install'} ${argument}\` applies it`)
})

const marketplacePluginFlag = Schema.optionalKey(Schema.String.annotate({ description: 'The plugin to take from a Claude Code marketplace.' }))
const packSubpathFlag = Schema.optionalKey(Schema.String.annotate({ description: 'Subdirectory of a git source that holds the pack.' }))
const projectScopeFlag = Schema.optionalKey(
  Schema.Boolean.annotate({ description: "Write this project's .notrecode/config.json instead of the installation's." }),
)
const packArgument = Schema.String.annotate({
  description:
    'A pack name (`notre packs list`), a pack .json file, - for stdin, a folder (notrecode.pack.json, a Claude Code plugin or marketplace) or a git URL.',
})
const packGrantFlag = Schema.optionalKey(
  Schema.Array(Schema.String).annotate({
    description: 'Grant one permission to the plugins the pack installs (fs.read:<path>, process, net, secret:<ALIAS>, operation:<id>, trusted); repeatable.',
  }),
)
export const preview = defineCliCommand({
  args: Schema.Struct({ pack: packArgument }),
  flags: Schema.Struct({
    plugin: marketplacePluginFlag,
    path: packSubpathFlag,
    project: projectScopeFlag,
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const selector = yield* selectorOf({ pack: args.pack, plugin: flags.plugin, path: flags.path })
      const plan = yield* caller.invoke(packsPreview, { ...selector, ...(flags.project === true ? { scope: 'project' as const } : {}) })
      yield* render(plan, showPreview(plan, args.pack))
    }),
})

const showResult = Effect.fn('show result')(function* (result: PackApplyResult, verb: string) {
  const out = yield* Output
  const counts = (['add', 'change', 'remove', 'skip'] as const)
    .map(action => [action, result.items.filter(item => item.action === action).length] as const)
    .filter(([, count]) => count > 0)
    .map(([action, count]) => `${count} ${pastTense[action]}`)
  yield* out.line(`${verb} pack ${result.pack}: ${counts.join(', ') || 'nothing to change'}`)
  if (result.installed.length > 0) yield* out.line(`  installed ${result.installed.join(', ')}`)
  if (result.enabled.length > 0) yield* out.line(`  enabled ${result.enabled.join(', ')}`)
  if (result.configured.length > 0) yield* out.line(`  configured ${result.configured.join(', ')}`)
  for (const file of result.files) yield* out.line(`  ${file.file}: ${file.change}`)
  const generation = result.generation
  if (generation !== null)
    yield* out.line(
      `  generation ${generation.generation}: ${[...generation.added.map(id => `+${id}`), ...generation.removed.map(id => `-${id}`), ...generation.changed.map(id => `~${id}`)].join(' ') || 'no plugin changed'}`,
    )
  if (result.unmapped.length > 0) yield* out.line(`  ${result.unmapped.length} part(s) not mapped; notre packs preview lists them`)
  yield* out.line(`  undo: notre packs remove ${result.pack}`)
})

export const install = defineCliCommand({
  args: Schema.Struct({ pack: packArgument }),
  flags: Schema.Struct({
    plugin: marketplacePluginFlag,
    path: packSubpathFlag,
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Install without showing the preview and asking.' })),
    project: projectScopeFlag,
    grant: packGrantFlag,
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    changed(
      Effect.gen(function* () {
        const caller = yield* Caller
        const confirm = yield* Confirm
        const selector = yield* selectorOf({ pack: args.pack, plugin: flags.plugin, path: flags.path })
        const scope = flags.project === true ? { scope: 'project' as const } : {}
        const plan = yield* caller.invoke(packsPreview, { ...selector, ...scope })
        if (flags.yes !== true) yield* showPlan(plan)
        const accepted = yield* confirm({
          yes: flags.yes === true,
          question: `${planHeader(plan)}? Each item above is applied through its operation; notre packs remove ${plan.pack} undoes it.`,
          unattended: { message: `installing pack ${plan.pack} needs a confirmation`, hint: `Re-run \`notre packs install ${args.pack} --yes\`.` },
        })
        if (!accepted) return yield* failure(`pack ${plan.pack} was not installed`, '`notre packs preview <pack>` shows what it contains.')
        const grant = flags.grant ?? []
        const result = yield* caller.invoke(packsInstall, {
          ...selector,
          ...scope,
          ...(grant.length === 0 ? {} : { grant }),
          confirm: true,
        })
        yield* render(result, showResult(result, plan.installed ? 'updated' : 'installed'))
      }),
    ),
})

export const update = defineCliCommand({
  args: Schema.Struct({
    name: Schema.String.annotate({ description: 'An installed pack (`notre packs list`).' }),
  }),
  flags: Schema.Struct({
    from: Schema.optionalKey(Schema.String.annotate({ description: 'Read the new version from here instead of where it was installed from.' })),
    plugin: marketplacePluginFlag,
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Update without showing the changes and asking.' })),
    grant: packGrantFlag,
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    changed(
      Effect.gen(function* () {
        const caller = yield* Caller
        const confirm = yield* Confirm
        const selector = flags.from === undefined ? { name: args.name } : yield* selectorOf({ pack: flags.from, plugin: flags.plugin })
        const source = 'name' in selector ? {} : selector
        const plan = yield* caller.invoke(packsPreview, selector)
        if (flags.yes !== true) yield* showPlan(plan)
        const accepted = yield* confirm({
          yes: flags.yes === true,
          question: `Update pack ${args.name} as listed above?`,
          unattended: { message: `updating pack ${args.name} needs a confirmation`, hint: `Re-run \`notre packs update ${args.name} --yes\`.` },
        })
        if (!accepted) return yield* failure(`pack ${args.name} was not updated`, '`notre packs preview` shows the diff.')
        const grant = flags.grant ?? []
        const result = yield* caller.invoke(packsUpdate, {
          name: args.name,
          ...source,
          ...(grant.length === 0 ? {} : { grant }),
          confirm: true,
        })
        yield* render(result, showResult(result, 'updated'))
      }),
    ),
})

type Part = 'plugins' | 'agents' | 'skills' | 'triggers' | 'mcpServers' | 'prompts'
const parts: ReadonlyArray<Part> = ['plugins', 'agents', 'skills', 'triggers', 'mcpServers', 'prompts']
const isPart = (value: string): value is Part => parts.some(part => part === value)

/** A comma-separated flag as the ids it names: `--plugins a,b` is two, and an empty value is none. */
const commaList = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)

export const exportPack = defineCliCommand({
  args: Schema.Struct({
    name: Schema.String.annotate({ description: 'Name of the pack (lower-case letters, digits, ".", "_", "-").' }),
  }),
  flags: Schema.Struct({
    plugins: Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated plugin ids; default: every enabled plugin.' })),
    include: Schema.optionalKey(
      Schema.String.annotate({ description: 'Comma-separated parts: plugins, agents, skills, triggers, mcpServers, prompts; default: all.' }),
    ),
    version: Schema.optionalKey(Schema.String.annotate({ description: "The pack's own version, e.g. 1.0.0." })),
    save: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write it to <home>/packs/<name>.json instead of stdout.' })),
  }),
  prepare: bootedProfile,
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const installation = yield* installationOf
      const out = yield* Output
      const plugins = commaList(flags.plugins)
      const include = commaList(flags.include)
      const unknown = include.filter(each => !isPart(each))
      if (unknown.length > 0) return yield* failure(`unknown part ${unknown.join(', ')}`, `Pick from ${parts.join(', ')}.`, 'invalid_value')
      const pack = yield* caller.invoke(packsExport, {
        name: args.name,
        ...(plugins.length === 0 ? {} : { plugins }),
        ...(include.length === 0 ? {} : { include: include.filter(isPart) }),
        ...(flags.version === undefined ? {} : { version: flags.version }),
      })
      const text = `${JSON.stringify(pack, null, 2)}\n`
      if (flags.save !== true) return yield* out.write(text)
      // `--save` writes in this installation's home; over `--remote` the document crossed the wire, the file did not.
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(installation.home, 'packs', `${pack.name}.json`)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(file, text)
      yield* render(pack, out.line(`saved ${file}; install it elsewhere with \`notre packs install ${pack.name}\` once copied there`))
    }),
})
